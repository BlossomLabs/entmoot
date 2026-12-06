import type { FileHandle } from 'node:fs/promises';

/** A half-open byte range `[start, end)` of the file. */
export type Range = [number, number];

/** Caps that keep parsing bounded whatever the headers claim. */
const MAX_SECTIONS = 4096;
const MAX_LOAD_COMMAND_BYTES = 1 << 20;
const MAX_FAT_SLICES = 16;
const MAX_PE_SECTIONS = 96;

class Invalid extends Error {}

/** Bounds-checked reads: any offset outside the file means "not a valid executable". */
class Reader {
  private readonly fh: FileHandle;
  readonly size: number;
  constructor(
    fh: FileHandle,
    size: number,
    private readonly signal?: AbortSignal,
  ) {
    this.fh = fh;
    this.size = size;
  }
  async bytes(at: number, len: number): Promise<Buffer> {
    this.signal?.throwIfAborted(); // every header and section-table loop reads through here
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(len) || at < 0 || len < 0 || at + len > this.size) throw new Invalid();
    const b = Buffer.alloc(len);
    const { bytesRead } = await this.fh.read(b, 0, len, at);
    if (bytesRead !== len) throw new Invalid();
    return b;
  }
}

const inFile = (r: Reader, off: number, len: number) => Number.isSafeInteger(off) && Number.isSafeInteger(len) && off >= 0 && len >= 0 && off + len <= r.size;
const u64 = (b: Buffer, at: number, le: boolean): number => {
  const v = le ? b.readBigUInt64LE(at) : b.readBigUInt64BE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Invalid();
  return Number(v);
};

/** ELF: sane e_ident, ET_EXEC/ET_DYN, a section table inside the file. Data = SHT_PROGBITS without SHF_EXECINSTR. */
async function elf(r: Reader): Promise<Range[]> {
  const h = await r.bytes(0, 64);
  const cls = h[4];
  const data = h[5];
  if ((cls !== 1 && cls !== 2) || (data !== 1 && data !== 2) || h[6] !== 1) throw new Invalid();
  const is64 = cls === 2;
  const le = data === 1;
  const u16 = (b: Buffer, at: number) => (le ? b.readUInt16LE(at) : b.readUInt16BE(at));
  const u32 = (b: Buffer, at: number) => (le ? b.readUInt32LE(at) : b.readUInt32BE(at));
  const type = u16(h, 16);
  if (type !== 2 && type !== 3) throw new Invalid();
  const shoff = is64 ? u64(h, 0x28, le) : u32(h, 0x20);
  const shentsize = u16(h, is64 ? 0x3a : 0x2e);
  const shnum = u16(h, is64 ? 0x3c : 0x30);
  if (shentsize !== (is64 ? 64 : 40) || shnum < 1 || shnum > MAX_SECTIONS || shoff === 0) throw new Invalid();
  const table = await r.bytes(shoff, shnum * shentsize);
  const out: Range[] = [];
  for (let i = 0; i < shnum; i++) {
    const s = i * shentsize;
    const shType = u32(table, s + 4);
    const flags = is64 ? u64(table, s + 8, le) : u32(table, s + 8);
    const off = is64 ? u64(table, s + 0x18, le) : u32(table, s + 0x10);
    const size = is64 ? u64(table, s + 0x20, le) : u32(table, s + 0x14);
    if (shType === 1 && (flags & 0x4) === 0 && size > 0 && inFile(r, off, size)) out.push([off, off + size]);
  }
  return out;
}

const cstr = (b: Buffer, at: number, len: number) => {
  const s = b.subarray(at, at + len);
  const z = s.indexOf(0);
  return s.subarray(0, z === -1 ? len : z).toString('latin1');
};

/** Section types with no bytes in the file (zerofill variants). */
const MACHO_ZEROFILL = new Set([0x1, 0xc, 0x12]);
const MACHO_CODE_ATTRS = 0x80000000 | 0x400; // S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS

/** A thin Mach-O at `base` (`len` bytes): valid ncmds/sizeofcmds, load commands inside. Data = __TEXT,__const/__cstring and __DATA* sections. */
async function machoThin(r: Reader, base: number, len: number): Promise<Range[]> {
  if (!inFile(r, base, len) || len < 32) throw new Invalid();
  const h = await r.bytes(base, 32);
  const magic = h.readUInt32BE(0);
  const le = magic === 0xcefaedfe || magic === 0xcffaedfe;
  const is64 = magic === 0xfeedfacf || magic === 0xcffaedfe;
  if (![0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) throw new Invalid();
  const u32 = (b: Buffer, at: number) => (le ? b.readUInt32LE(at) : b.readUInt32BE(at));
  const ncmds = u32(h, 16);
  const sizeofcmds = u32(h, 20);
  const hdr = is64 ? 32 : 28;
  if (ncmds < 1 || ncmds > MAX_SECTIONS || sizeofcmds > MAX_LOAD_COMMAND_BYTES || hdr + sizeofcmds > len) throw new Invalid();
  const cmds = await r.bytes(base + hdr, sizeofcmds);
  const out: Range[] = [];
  let at = 0;
  for (let i = 0; i < ncmds; i++) {
    if (at + 8 > sizeofcmds) throw new Invalid();
    const cmd = u32(cmds, at);
    const cmdsize = u32(cmds, at + 4);
    if (cmdsize < 8 || cmdsize % 4 !== 0 || at + cmdsize > sizeofcmds) throw new Invalid();
    if (cmd === (is64 ? 0x19 : 0x1)) {
      const segHdr = is64 ? 72 : 56;
      const sectSize = is64 ? 80 : 68;
      if (cmdsize < segHdr) throw new Invalid();
      const nsects = u32(cmds, at + segHdr - 8);
      if (nsects > MAX_SECTIONS || segHdr + nsects * sectSize > cmdsize) throw new Invalid();
      for (let j = 0; j < nsects; j++) {
        const s = at + segHdr + j * sectSize;
        const sect = cstr(cmds, s, 16);
        const seg = cstr(cmds, s + 16, 16);
        const size = is64 ? u64(cmds, s + 40, le) : u32(cmds, s + 36);
        const off = u32(cmds, s + (is64 ? 48 : 40));
        const flags = u32(cmds, s + (is64 ? 64 : 56));
        const isData = (seg === '__TEXT' && (sect === '__const' || sect === '__cstring')) || seg === '__DATA' || seg === '__DATA_CONST';
        if (isData && !MACHO_ZEROFILL.has(flags & 0xff) && (flags & MACHO_CODE_ATTRS) === 0 && size > 0 && off + size <= len) out.push([base + off, base + off + size]);
      }
    }
    at += cmdsize;
  }
  return out;
}

/** Universal binary: every slice must be a valid thin Mach-O. */
async function machoFat(r: Reader, is64: boolean): Promise<Range[]> {
  const h = await r.bytes(0, 8);
  const n = h.readUInt32BE(4);
  if (n < 1 || n > MAX_FAT_SLICES) throw new Invalid(); // also rejects Java class files (version >= 45)
  const entry = is64 ? 32 : 20;
  const t = await r.bytes(8, n * entry);
  const out: Range[] = [];
  for (let i = 0; i < n; i++) {
    const s = i * entry;
    const off = is64 ? u64(t, s + 8, false) : t.readUInt32BE(s + 8);
    const size = is64 ? u64(t, s + 16, false) : t.readUInt32BE(s + 12);
    out.push(...(await machoThin(r, off, size)));
  }
  return out;
}

/** PE: MZ, `PE\0\0` at e_lfanew, a section table inside the file. Data = initialized-data sections that are neither code nor executable. */
async function pe(r: Reader): Promise<Range[]> {
  const dos = await r.bytes(0, 64);
  const lfanew = dos.readUInt32LE(0x3c);
  const coff = await r.bytes(lfanew, 24);
  if (!coff.subarray(0, 4).equals(Buffer.from('PE\0\0', 'latin1'))) throw new Invalid();
  const nsec = coff.readUInt16LE(6);
  const optSize = coff.readUInt16LE(20);
  if (nsec < 1 || nsec > MAX_PE_SECTIONS) throw new Invalid();
  const table = await r.bytes(lfanew + 24 + optSize, nsec * 40);
  const out: Range[] = [];
  for (let i = 0; i < nsec; i++) {
    const s = i * 40;
    const rawSize = table.readUInt32LE(s + 16);
    const rawPtr = table.readUInt32LE(s + 20);
    const ch = table.readUInt32LE(s + 36);
    if ((ch & 0x40) !== 0 && (ch & 0x20) === 0 && (ch & 0x20000000) === 0 && rawSize > 0 && inFile(r, rawPtr, rawSize)) out.push([rawPtr, rawPtr + rawSize]);
  }
  return out;
}

/**
 * The file's non-executable data sections when it is a structurally valid ELF, Mach-O (thin or fat) or PE; otherwise
 * (no magic, bad headers, offsets outside the file) undefined. Parsing is bounded by fixed caps.
 */
export async function dataSections(fh: FileHandle, size: number, signal?: AbortSignal): Promise<Range[] | undefined> {
  const r = new Reader(fh, size, signal);
  try {
    if (size < 64) return undefined;
    const head = await r.bytes(0, 4);
    const magic = head.readUInt32BE(0);
    if (magic === 0x7f454c46) return await elf(r);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(magic)) return await machoThin(r, 0, size);
    if (magic === 0xcafebabe || magic === 0xcafebabf) return await machoFat(r, magic === 0xcafebabf);
    if (head[0] === 0x4d && head[1] === 0x5a) return await pe(r);
    return undefined;
  } catch (e) {
    if (e instanceof Invalid || e instanceof RangeError) return undefined;
    throw e;
  }
}

/** A path that plausibly holds a program or library: a shared-object/program name or a bin/lib directory. */
export function programPath(path: string): boolean {
  const parts = path.split('/');
  const base = parts[parts.length - 1] ?? '';
  return /\.so(?:\.[\w.]*)?$|\.dylib$|\.(?:dll|exe)$/i.test(base) || parts.slice(0, -1).some((p) => ['bin', 'sbin', 'lib', 'lib64'].includes(p));
}

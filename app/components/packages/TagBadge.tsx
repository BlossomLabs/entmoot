// A package tag (`latest`, `quickbeam`, …). `quickbeam` marks a version that is published but not released yet.
const STYLE: Record<string, string> = {
  latest: 'bg-[#F3E8FD] text-[#6B21A8] dark:bg-[#3B1D5C] dark:text-[#E4CCFF]',
  quickbeam: 'bg-[#FFF6DE] text-[#7A4F00] dark:bg-[#4A3500] dark:text-[#FFE3A3]',
};
const OTHER = 'bg-[#EEEEEE] text-[#3D3D3D] dark:bg-[#2A2A2A] dark:text-[#D0D0D0]';

export function UnreleasedBadge() {
  return <span className="rounded-md bg-[#FFB800] px-2 py-0.5 text-xs font-semibold text-[#3D2600]">Unreleased</span>;
}

/** `compact`: the tag name alone (version tables); otherwise "tag → version". */
export default function TagBadge({ tag, version, unreleased, compact }: { tag: string; version?: string; unreleased?: boolean; compact?: boolean }) {
  const style = STYLE[tag] ?? OTHER;
  if (compact)
    return (
      <span className="inline-flex items-center gap-1.5">
        <span className={`rounded-md px-2 py-0.5 font-mono text-xs ${style}`}>{tag}</span>
        {unreleased && <UnreleasedBadge />}
      </span>
    );
  return (
    <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-[13px] font-semibold ${style}`}>
      <span>
        {tag} → {version ?? 'none'}
      </span>
      {unreleased && <UnreleasedBadge />}
    </span>
  );
}

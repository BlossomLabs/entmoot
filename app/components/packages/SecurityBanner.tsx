// The `security` text record of a release, set by the publisher (e.g. a disclosed vulnerability).
export default function SecurityBanner({ text }: { text: string | undefined }) {
  if (!text) return null;
  return (
    <div role="note" className="flex flex-wrap items-start gap-3 rounded-xl border border-[#F3B9B9] bg-[#FDECEC] px-5 py-4 text-[#002C41] dark:border-[#7A2A2A] dark:bg-[#3A1616] dark:text-[#F8E1E1]">
      <span className="rounded-md bg-[#B42318] px-2 py-0.5 text-xs font-bold text-white">Security notice</span>
      <span className="flex-[1_1_400px] text-sm leading-relaxed">
        <span className="whitespace-pre-line break-words">{text}</span>{' '}
        <span className="opacity-80">
          Set by the publisher as this version’s <code className="font-mono text-xs">security</code> text record.
        </span>
      </span>
    </div>
  );
}

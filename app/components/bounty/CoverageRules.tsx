// What the bounty pays for: the agreed scope, copied from docs/superpowers/specs/2026-12-06-agent-reviews-design.md
// §5 "What counts as a bug", with ruling R22's severity mapping (low and info findings are never claimable) and
// the §5 accepted residual: keys inside executables, listed as info, stay in bounty scope.

const PAYS = [
  'Something malicious or hidden: an image not built from the upstream version the manifest names, extra binaries, undisclosed data sent elsewhere.',
  "Packaging mistakes that put users at risk: keys or secrets shipped; admin panels or RPC ports exposed by default; privileged containers or host access the manifest doesn't disclose; setup-wizard defaults that can lose funds (e.g. a wrong fee recipient).",
  'Vulnerabilities already public at attestation time: an advisory (CVE / GitHub advisory) published before the attestation timestamp, with a fixed version available.',
  'The release not matching what it claims: upstream version, platforms, listed files.',
];
const DOES_NOT_PAY = [
  'Vulnerabilities disclosed after the attestation, in dependencies or upstream — they get a patched release and a security record.',
  "Bugs in the upstream software itself (e.g. a Prysm bug) — upstream's own bounty programme.",
  'Risks the release discloses itself (manifest, warnings, disclaimer).',
  'Attacks that require control of the box already (e.g. root).',
];
const SEVERITY = [
  'critical — funds or keys at risk, or malicious content',
  'high — users exposed by default',
  'medium — a mismatch with no direct harm',
];

export default function CoverageRules() {
  return (
    <section aria-labelledby="rules-h" className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-6 text-[15px] leading-relaxed">
      <h2 id="rules-h" className="m-0 text-xl font-bold">
        What the bounty covers
      </h2>
      <p className="m-0">
        A review vouches for the release as of its attestation timestamp. The bounty pays for what a careful reviewer could have caught that day.
      </p>
      <p className="m-0">
        A release is covered for 90 days after a good-to-go review by a reviewer the pool had approved when it attested. A claim on a release with
        no such review in its window is refused by the pool.
      </p>
      <div className="flex flex-wrap gap-6">
        <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-2">
          <h3 className="m-0 text-base font-bold">Pays</h3>
          <ul className="m-0 flex flex-col gap-1.5 pl-5">
            {PAYS.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </div>
        <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-2">
          <h3 className="m-0 text-base font-bold">Doesn't pay</h3>
          <ul className="m-0 flex flex-col gap-1.5 pl-5">
            {DOES_NOT_PAY.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <h3 className="m-0 text-base font-bold">Severity</h3>
        <ul className="m-0 flex flex-col gap-1 pl-5">
          {SEVERITY.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
        <p className="m-0">The owner picks the amount up to the cap. The advisory's publish date settles "already public".</p>
        <p className="m-0">
          A reviewer's report also lists low and info findings, which leave its verdict good to go: for example known vulnerabilities the scanner
          rates Medium (low) or Low, Negligible or Unknown (info), while Critical or High ones are high. The pool pays only on critical, high and
          medium, so low and info findings are never claimable.
        </p>
        <p className="m-0">
          A private key inside a program or library's data section is listed by the reviewer as info rather than flagged, because libraries ship
          real self-test keys. A careful reviewer reading the listed paths can still catch a real key hidden that way, so it remains in scope for the
          bounty.
        </p>
      </div>
    </section>
  );
}

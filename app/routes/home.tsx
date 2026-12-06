import { useState } from 'react';
import { Link, useNavigate } from 'react-router';

export function meta() {
  return [{ title: 'Entmoot' }];
}

const card = 'flex flex-col gap-4.5 rounded-2xl border border-border bg-surface p-8';
const kicker = 'm-0 text-[15px] font-bold uppercase tracking-[0.04em] text-purple';
const field =
  'min-h-11 flex-[1_1_220px] rounded-lg border border-[#C2C2C2] bg-surface px-3.5 text-[15px] text-ink placeholder:text-muted';
const button = 'inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg bg-primary px-5 text-[15px] font-semibold text-white hover:bg-primary-hover';

const STEPS = [
  ['Records live on Arbitrum', 'Owners edit them there for cents. Package versions can never be changed once published.'],
  ['A gateway fetches a proof', 'Anyone can run one. A wrong proof fails, so the worst a gateway can do is not answer.'],
  ['Ethereum checks it', 'The resolver has no admin and no signing key. It only accepts what Arbitrum’s state really holds.'],
] as const;

export default function Home() {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const search = (e: React.FormEvent) => {
    e.preventDefault();
    const query = q.trim();
    navigate(query ? `/packages?${new URLSearchParams({ q: query })}` : '/packages');
  };

  return (
    <div className="flex flex-col gap-12">
      <section className="flex max-w-[820px] flex-col gap-4">
        <h1 className="m-0 text-4xl font-bold leading-[1.12] md:text-[52px]">DAppNode packages you can check for yourself</h1>
        <p className="m-0 text-lg leading-relaxed text-muted md:text-xl">
          Records live on Arbitrum. Ethereum checks a storage proof for every answer, so the server that delivers them can go offline,
          but it can’t lie.
        </p>
      </section>

      <section className="grid grid-cols-[repeat(auto-fit,minmax(320px,1fr))] gap-6">
        <div className={card}>
          <h2 className={kicker}>DAppNode packages</h2>
          <p className="m-0 text-[22px] font-semibold leading-snug">Find a package and check which release it points to</p>
          <form role="search" onSubmit={search} className="flex flex-wrap gap-2.5">
            <label htmlFor="pkg-q" className="sr-only">
              Package name
            </label>
            <input id="pkg-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="prysm, nethermind, geth…" className={field} />
            <button type="submit" className={button}>
              Search
            </button>
          </form>
          <p className="m-0 text-sm text-muted">
            Packages copied from Aragon APM, under{' '}
            <Link to="/packages/dnp" className="font-mono text-[13px]">
              dnp.dappnode.blossomlabs.eth
            </Link>{' '}
            and{' '}
            <Link to="/packages/public" className="font-mono text-[13px]">
              public.dappnode.blossomlabs.eth
            </Link>
            .
          </p>
        </div>
        <div className={card}>
          <h2 className={kicker}>Durin names</h2>
          <p className="m-0 text-[22px] font-semibold leading-snug">Look up a name, or move yours to Arbitrum</p>
          <p className="m-0 text-sm text-muted">Coming soon. The same checks, for any ENS name that points its records to Arbitrum.</p>
        </div>
      </section>

      <section className="flex flex-col gap-5">
        <h2 className="m-0 text-[28px] font-bold">How an answer is checked</h2>
        <ol className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-5 p-0">
          {STEPS.map(([title, body], i) => (
            <li key={title} className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-6">
              <span aria-hidden="true" className="flex h-9 w-9 items-center justify-center rounded-full bg-[#E6F7FD] font-bold text-primary">
                {i + 1}
              </span>
              <strong className="text-[17px]">{title}</strong>
              <span className="text-[15px] leading-normal text-muted">{body}</span>
            </li>
          ))}
        </ol>
        <p className="m-0 rounded-xl bg-[#FFF6DE] px-5 py-4 text-[15px] leading-normal text-[#002C41]">
          Changes take <strong>a few hours</strong> to show up on Ethereum, while Arbitrum’s state gets posted and confirmed there.
        </p>
      </section>

      {/* Task 7: "Latest reviews" section goes here (from the review index, labelled not yet proven). */}
    </div>
  );
}

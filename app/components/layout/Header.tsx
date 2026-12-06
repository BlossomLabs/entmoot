import { Link } from 'react-router';
import Nav from './Nav';

export default function Header() {
  return (
    <header className="border-b border-border bg-surface">
      <div className="mx-auto flex max-w-[1200px] flex-wrap items-center gap-7 px-6 py-3.5">
        <Link to="/" className="flex items-center gap-2.5 no-underline text-ink">
          <img src="/entmoot-logo.svg" alt="" width={28} height={28} />
          <span className="text-lg font-bold">entmoot</span>
        </Link>
        <Nav />
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <span className="rounded-full bg-[#E6F7FD] px-3 py-1.5 text-[13px] text-navy">Ethereum · Arbitrum One</span>
        </div>
      </div>
    </header>
  );
}

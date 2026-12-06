import { NavLink } from 'react-router';

const link = 'no-underline text-ink hover:text-link';

export default function Nav() {
  return (
    <nav aria-label="Main" className="flex gap-5 font-medium">
      <NavLink to="/packages" className={link}>Packages</NavLink>
      <NavLink to="/reviewers" className={link}>Reviews</NavLink>
      <NavLink to="/bounty" className={link}>Bounty</NavLink>
      <span aria-disabled="true" className="cursor-not-allowed text-muted opacity-60">Names — coming soon</span>
    </nav>
  );
}

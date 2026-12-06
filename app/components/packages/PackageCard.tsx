// One package in the list: a table row built from Entmoot's index (labelled as such by the list around it).
import { useState } from 'react';
import { Link } from 'react-router';
import { type PackageCard as Card, avatarUrl } from '../../lib/index-api';

/** Up to two letters: the first letters of the first two words, or the first two letters of one word. */
export function initials(name: string): string {
  const words = name.split(/[^a-z0-9]+/i).filter(Boolean);
  const s = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '?').slice(0, 2);
  return s.toUpperCase();
}

/** The package's image, or its initials when there is none or it fails to load. */
export function PackageAvatar({ name, src, size }: { name: string; src: string | undefined; size: number }) {
  const [failed, setFailed] = useState<string | undefined>(undefined);
  const style = { width: size, height: size };
  const radius = size >= 64 ? 'rounded-[18px]' : 'rounded-[10px]';
  if (src && failed !== src)
    return (
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        style={style}
        onError={() => setFailed(src)}
        className={`flex-none border border-border bg-white object-cover ${radius}`}
      />
    );
  return (
    <span
      aria-hidden="true"
      style={{ ...style, fontSize: size * 0.36 }}
      className={`flex flex-none items-center justify-center bg-linear-to-br from-[#007DFC] to-[#9333EA] font-bold text-white ${radius}`}
    >
      {initials(name)}
    </span>
  );
}

export default function PackageCard({ card }: { card: Card }) {
  return (
    <tr className="border-b border-border last:border-b-0">
      <td className="px-4 py-3.5">
        <Link to={`/packages/${card.ns}/${card.name}`} className="flex items-center gap-3.5 text-ink no-underline">
          <PackageAvatar name={card.name} src={avatarUrl(card.avatarCid)} size={44} />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-[15px] font-semibold text-link">{card.name}</span>
            {card.shortDescription && <span className="text-[13px] text-muted">{card.shortDescription}</span>}
          </span>
        </Link>
      </td>
      <td className="px-4 py-3.5">
        {card.latest ? (
          <span className="rounded-md bg-[#F3E8FD] px-2 py-0.5 font-mono text-[13px] text-[#6B21A8]">{card.latest}</span>
        ) : (
          <span className="text-[13px] text-muted">none</span>
        )}
      </td>
      <td className="px-4 py-3.5 text-sm">{card.versions}</td>
      <td className="px-4 py-3.5 text-[13px] text-muted">{card.categories.join(', ')}</td>
    </tr>
  );
}

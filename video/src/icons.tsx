import React from 'react';
import { C } from './theme';

type P = { size?: number; color?: string };

export const Logo: React.FC<{ size?: number }> = ({ size = 28 }) => (
  <svg width={size} height={size} viewBox="0 0 28 28">
    <defs>
      <linearGradient id="lg-a" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stopColor="#5A2DCB" />
        <stop offset="1" stopColor="#FFB800" />
      </linearGradient>
      <linearGradient id="lg-b" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stopColor="#00B1F4" />
        <stop offset="1" stopColor="#DE0CF5" />
      </linearGradient>
      <linearGradient id="lg-m" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#000000" />
        <stop offset="1" stopColor="#FFFFFF" />
      </linearGradient>
      <mask id="lg-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="28" height="28">
        <rect x="0" y="0" width="28" height="28" fill="url(#lg-m)" />
      </mask>
    </defs>
    <rect x="0.5" y="0.5" width="27" height="27" rx="8" fill="url(#lg-a)" />
    <rect x="0.5" y="0.5" width="27" height="27" rx="8" fill="url(#lg-b)" mask="url(#lg-mask)" />
    <g transform="translate(14 14) scale(0.82) translate(-14 -13.6) rotate(-8 14 16)">
      <path d="M8.6 13.4C5.8 13.2 4.4 10.8 5.4 8.6c.6-1.4 2-2.2 3.4-2.1C9.4 3.6 11.6 1.8 14.4 1.8c2.6 0 4.6 1.6 5.2 3.8 2.2.1 3.8 1.8 3.6 4-.2 2.2-2 3.8-4.2 3.8z" fill="#FFFFFF" />
      <path d="M14 13.2v4.6" stroke="#FFFFFF" strokeWidth="2.8" strokeLinecap="round" />
      <path d="M14 17.6 11.4 20.4 10 24.2H8M14 17.6 16.8 20.8 19.4 23.4 20.4 22.4" fill="none" stroke="#FFFFFF" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </g>
  </svg>
);

const S: React.FC<P & { children: React.ReactNode }> = ({ size = 64, children }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" fill="none" strokeLinecap="round" strokeLinejoin="round">
    {children}
  </svg>
);

export const Person: React.FC<P> = ({ size, color = C.ink }) => (
  <S size={size}>
    <circle cx="24" cy="16" r="8" stroke={color} strokeWidth="3.5" />
    <path d="M9 42c1.5-8 7.5-12 15-12s13.5 4 15 12" stroke={color} strokeWidth="3.5" />
  </S>
);

export const Agent: React.FC<P> = ({ size, color = C.blue }) => (
  <S size={size}>
    <path d="M24 5v6" stroke={color} strokeWidth="3.5" />
    <circle cx="24" cy="5" r="2.5" fill={color} />
    <rect x="8" y="11" width="32" height="26" rx="8" stroke={color} strokeWidth="3.5" />
    <circle cx="18" cy="23" r="3.2" fill={color} />
    <circle cx="30" cy="23" r="3.2" fill={color} />
    <path d="M18 31h12" stroke={color} strokeWidth="3" />
    <path d="M4 22v6M44 22v6" stroke={color} strokeWidth="3.5" />
  </S>
);

export const Key: React.FC<P> = ({ size, color = C.ink }) => (
  <S size={size}>
    <circle cx="15" cy="24" r="9" stroke={color} strokeWidth="3.5" />
    <path d="M24 24h19M36 24v7M42 24v5" stroke={color} strokeWidth="3.5" />
  </S>
);

export const Doc: React.FC<P> = ({ size, color = C.ink }) => (
  <S size={size}>
    <path d="M12 5h17l9 9v29H12z" stroke={color} strokeWidth="3.5" />
    <path d="M29 5v9h9M18 24h14M18 31h14M18 38h9" stroke={color} strokeWidth="3" />
  </S>
);

export const Box: React.FC<P> = ({ size, color = C.ink }) => (
  <S size={size}>
    <path d="M24 5 41 14v20L24 43 7 34V14z" stroke={color} strokeWidth="3.5" />
    <path d="M7 14l17 9 17-9M24 23v20" stroke={color} strokeWidth="3" />
  </S>
);

export const Bug: React.FC<P> = ({ size, color = C.red }) => (
  <S size={size}>
    <ellipse cx="24" cy="27" rx="10" ry="13" stroke={color} strokeWidth="3.5" />
    <path d="M24 14v26M17 11l3 4M31 11l-3 4M14 22H6M14 30H6M34 22h8M34 30h8M15 37l-6 4M33 37l6 4" stroke={color} strokeWidth="3" />
  </S>
);

export const Coin: React.FC<P> = ({ size, color = C.amber }) => (
  <S size={size}>
    <circle cx="24" cy="24" r="19" fill={color} />
    <text x="24" y="32" textAnchor="middle" fontSize="23" fontWeight="700" fill="#fff" fontFamily="sans-serif">$</text>
  </S>
);

export const Lock: React.FC<P & { open?: number }> = ({ size, color = C.ink, open = 0 }) => (
  <S size={size}>
    <path d={`M15 21v-6a9 9 0 0 1 18 0v${mix6(open)}`} stroke={color} strokeWidth="3.5" />
    <rect x="9" y="21" width="30" height="22" rx="5" fill={color} />
  </S>
);
const mix6 = (open: number) => (6 - open * 8).toFixed(2);

export const Server: React.FC<P> = ({ size, color = C.ink }) => (
  <S size={size}>
    <rect x="8" y="7" width="32" height="14" rx="4" stroke={color} strokeWidth="3.5" />
    <rect x="8" y="27" width="32" height="14" rx="4" stroke={color} strokeWidth="3.5" />
    <circle cx="15" cy="14" r="2.2" fill={color} />
    <circle cx="15" cy="34" r="2.2" fill={color} />
  </S>
);

export const Shield: React.FC<P> = ({ size, color = C.green }) => (
  <S size={size}>
    <path d="M24 4 40 10v12c0 11-7 18-16 22C15 40 8 33 8 22V10z" stroke={color} strokeWidth="3.5" />
    <path d="m17 24 5 5 9-10" stroke={color} strokeWidth="3.5" />
  </S>
);

export const Chain: React.FC<P> = ({ size, color = C.ink }) => (
  <S size={size}>
    <path d="M24 4 41 14v20L24 44 7 34V14z" stroke={color} strokeWidth="3.5" />
    <path d="M24 4v40M7 14l34 20M41 14 7 34" stroke={color} strokeWidth="1.8" opacity="0.5" />
  </S>
);

export const Check: React.FC<P> = ({ size = 40, color = C.green }) => (
  <S size={size}>
    <circle cx="24" cy="24" r="20" fill={color} />
    <path d="m15 24 6 6 12-13" stroke="#fff" strokeWidth="4.5" />
  </S>
);

export const Cross: React.FC<P> = ({ size = 40, color = C.red }) => (
  <S size={size}>
    <circle cx="24" cy="24" r="20" fill={color} />
    <path d="m17 17 14 14M31 17 17 31" stroke="#fff" strokeWidth="4.5" />
  </S>
);

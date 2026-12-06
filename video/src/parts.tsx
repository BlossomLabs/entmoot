import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
import { Logo } from './icons';
import { C, MONO, SANS, ramp, rise } from './theme';

/** A slide: header bar, kicker and title, then the body. Cuts in with a quick fade, like a slide change. */
export const Slide: React.FC<{ kicker: string; title: string; titleAt?: number; children: React.ReactNode }> = ({
  kicker,
  title,
  titleAt = 0,
  children,
}) => {
  const frame = useCurrentFrame();
  const enter = interpolate(frame, [0, 6], [0, 1], { extrapolateRight: 'clamp' });
  const t = ramp(frame, titleAt, 0.5);
  return (
    <AbsoluteFill style={{ background: C.bg, fontFamily: SANS, color: C.ink, opacity: enter }}>
      <div
        style={{
          height: 88,
          borderBottom: `2px solid ${C.line}`,
          display: 'flex',
          alignItems: 'center',
          gap: 16,
          padding: '0 120px',
        }}
      >
        <Logo size={44} />
        <span style={{ fontWeight: 700, fontSize: 30 }}>entmoot</span>
      </div>
      <div style={{ padding: '64px 120px 0' }}>
        <div style={{ color: C.blue, fontWeight: 600, fontSize: 28, letterSpacing: 3, textTransform: 'uppercase' }}>
          {kicker}
        </div>
        <div style={{ fontWeight: 700, fontSize: 72, lineHeight: 1.15, marginTop: 10, ...rise(t, 20) }}>{title}</div>
      </div>
      <div style={{ position: 'absolute', left: 120, right: 120, top: 360, bottom: 80 }}>{children}</div>
    </AbsoluteFill>
  );
};

export const Card: React.FC<{
  children: React.ReactNode;
  style?: React.CSSProperties;
  tone?: 'plain' | 'blue' | 'amber' | 'green' | 'red' | 'grey';
}> = ({ children, style, tone = 'plain' }) => {
  const tones = {
    plain: [C.bg, C.line],
    blue: [C.blueBg, '#B8E4F7'],
    amber: [C.amberBg, '#F5DFA0'],
    green: [C.greenBg, '#BFE3D1'],
    red: [C.redBg, '#F4C0BB'],
    grey: [C.soft, C.line],
  }[tone];
  return (
    <div
      style={{
        background: tones[0],
        border: `3px solid ${tones[1]}`,
        borderRadius: 28,
        padding: '28px 34px',
        boxShadow: '0 6px 24px rgba(0,44,65,0.06)',
        ...style,
      }}
    >
      {children}
    </div>
  );
};

/** A label under or beside an icon. */
export const Label: React.FC<{ children: React.ReactNode; size?: number; color?: string; weight?: number; style?: React.CSSProperties }> = ({
  children,
  size = 34,
  color = C.ink,
  weight = 600,
  style,
}) => <div style={{ fontSize: size, fontWeight: weight, color, lineHeight: 1.25, ...style }}>{children}</div>;

export const Pill: React.FC<{ children: React.ReactNode; color?: string; bg?: string; style?: React.CSSProperties }> = ({
  children,
  color = C.ink,
  bg = C.soft,
  style,
}) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: 12,
      padding: '10px 24px',
      borderRadius: 999,
      background: bg,
      color,
      fontSize: 30,
      fontWeight: 600,
      ...style,
    }}
  >
    {children}
  </span>
);

/** A horizontal arrow that draws itself as `t` goes 0 → 1. */
export const Arrow: React.FC<{ width: number; t: number; color?: string; flip?: boolean; dashed?: boolean }> = ({
  width,
  t,
  color = C.mute,
  flip,
  dashed,
}) => {
  const len = (width - 22) * t;
  return (
    <svg width={width} height={40} style={{ transform: flip ? 'scaleX(-1)' : undefined, overflow: 'visible' }}>
      <line x1={0} y1={20} x2={len} y2={20} stroke={color} strokeWidth={5} strokeLinecap="round" strokeDasharray={dashed ? '12 12' : undefined} />
      {t > 0.95 && <path d={`M${width - 26} 8 L${width - 4} 20 L${width - 26} 32`} fill="none" stroke={color} strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
};

/** Icon above a label, centred. */
export const Node: React.FC<{ icon: React.ReactNode; label: React.ReactNode; sub?: React.ReactNode; style?: React.CSSProperties }> = ({
  icon,
  label,
  sub,
  style,
}) => (
  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, textAlign: 'center', ...style }}>
    {icon}
    <Label>{label}</Label>
    {sub && <Label size={26} weight={500} color={C.ink2}>{sub}</Label>}
  </div>
);

/** A technical detail the narration leaves out: small, grey, monospace. */
export const Tech: React.FC<{ children: React.ReactNode; style?: React.CSSProperties }> = ({ children, style }) => (
  <span
    style={{
      display: 'inline-block',
      fontFamily: MONO,
      fontSize: 21,
      fontWeight: 500,
      color: '#4B5B66',
      background: C.soft,
      border: `1.5px solid ${C.line}`,
      borderRadius: 10,
      padding: '5px 12px',
      lineHeight: 1.35,
      whiteSpace: 'nowrap',
      ...style,
    }}
  >
    {children}
  </span>
);

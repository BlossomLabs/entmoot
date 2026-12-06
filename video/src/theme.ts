import { loadFont } from '@remotion/google-fonts/Poppins';
import { loadFont as loadMono } from '@remotion/google-fonts/JetBrainsMono';
import { Easing, interpolate, spring } from 'remotion';
import { FPS } from './timing';

// The Entmoot design's palette (Entmoot — page designs artifact).
export const C = {
  bg: '#FFFFFF',
  soft: '#F8F8F8',
  line: '#DDDDDD',
  mute: '#C2C2C2',
  ink: '#002C41',
  ink2: '#3D3D3D',
  blue: '#006BD6',
  blueBg: '#E6F7FD',
  purple: '#5A2DCB',
  amber: '#FFB800',
  amberBg: '#FFF6DE',
  green: '#12805C',
  greenBg: '#E7F6EF',
  red: '#D92D20',
  redBg: '#FDECEA',
};

export const SANS = loadFont('normal', { weights: ['400', '500', '600', '700'], subsets: ['latin'] }).fontFamily;
export const MONO = loadMono('normal', { weights: ['400', '500'], subsets: ['latin'] }).fontFamily;

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const;

/** 0 → 1 over `dur` seconds, starting `at` seconds into the slide. */
export const ramp = (frame: number, at: number, dur = 0.45) =>
  interpolate(frame, [at * FPS, (at + dur) * FPS], [0, 1], { ...clamp, easing: Easing.out(Easing.cubic) });

/** A springy 0 → 1 starting `at` seconds into the slide. */
export const pop = (frame: number, at: number) =>
  spring({ frame: frame - at * FPS, fps: FPS, config: { damping: 14, stiffness: 170, mass: 0.7 } });

export const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** Fade and rise in. */
export const rise = (t: number, px = 28): React.CSSProperties => ({
  opacity: t,
  transform: `translateY(${(1 - t) * px}px)`,
});

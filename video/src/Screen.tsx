import React from 'react';
import { AbsoluteFill, Easing, Img, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { Tech } from './parts';
import { C, SANS, ramp } from './theme';
import { FPS } from './timing';

// A page of the Entmoot design (public/shots/*.png, 1920 px wide) under a moving camera.
// Coordinates are pixels of the screenshot. A camera key {at, cx, cy, z} puts point (cx, cy) at the
// centre of the frame at zoom z; the camera eases from one key to the next. A highlight dims the
// rest of the page around a box and can show a technical note under it.

export type Cam = { at: number; cx: number; cy: number; z: number; dur?: number };
export type Mark = { from: number; to?: number; x: number; y: number; w: number; h: number; note?: string; noteRight?: boolean };

const W = 1920;
const H = 1080;
const MOVE = 0.9;

function camAt(frame: number, keys: Cam[]): { cx: number; cy: number; z: number } {
  let cur = keys[0];
  for (let i = 1; i < keys.length; i++) {
    const k = keys[i];
    const t = interpolate(frame, [k.at * FPS, (k.at + (k.dur ?? MOVE)) * FPS], [0, 1], {
      extrapolateLeft: 'clamp',
      extrapolateRight: 'clamp',
      easing: Easing.inOut(Easing.cubic),
    });
    if (t <= 0) break;
    cur = { at: k.at, cx: cur.cx + (k.cx - cur.cx) * t, cy: cur.cy + (k.cy - cur.cy) * t, z: cur.z + (k.z - cur.z) * t };
  }
  return cur;
}

export const Screen: React.FC<{ shot: string; height: number; cams: Cam[]; marks?: Mark[]; enterAt?: number }> = ({
  shot,
  height,
  cams,
  marks = [],
  enterAt = 0,
}) => {
  const frame = useCurrentFrame();
  const { cx, cy, z } = camAt(frame, cams);
  const tx = W / 2 - cx * z;
  const ty = H / 2 - cy * z;
  const enter = interpolate(frame, [enterAt * FPS, enterAt * FPS + 8], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const live = marks.map((m) => {
    const on = ramp(frame, m.from, 0.35);
    const off = m.to === undefined ? 0 : ramp(frame, m.to, 0.3);
    return { m, v: on * (1 - off) };
  });
  const dim = Math.max(0, ...live.map((l) => l.v));
  return (
    <AbsoluteFill style={{ background: '#F8F8F8', opacity: enter, overflow: 'hidden', fontFamily: SANS }}>
      <div style={{ position: 'absolute', left: 0, top: 0, width: W, height, transform: `translate(${tx}px, ${ty}px) scale(${z})`, transformOrigin: '0 0' }}>
        <Img src={staticFile(`shots/${shot}.png`)} style={{ width: W, height, display: 'block' }} />
        {live
          .filter((l) => l.v > 0)
          .map(({ m, v }, i) => (
            <React.Fragment key={i}>
              <div
                style={{
                  position: 'absolute',
                  left: m.x - 10,
                  top: m.y - 10,
                  width: m.w + 20,
                  height: m.h + 20,
                  borderRadius: 22,
                  border: `5px solid ${C.blue}`,
                  boxShadow: `0 0 0 9999px rgba(0, 44, 65, ${0.38 * v * (dim > 0 ? 1 : 0)})`,
                  opacity: v,
                }}
              />
              {m.note && (
                <div style={{ position: 'absolute', ...(m.noteRight ? { right: W - (m.x + m.w + 10) } : { left: m.x - 10 }), top: m.y + m.h + 22, opacity: v, transform: `translateY(${(1 - v) * 10}px)` }}>
                  <Tech style={{ fontSize: 24 / Math.max(z, 1), background: '#fff', borderColor: C.blue, color: C.ink }}>{m.note}</Tech>
                </div>
              )}
            </React.Fragment>
          ))}
      </div>
      <div
        style={{
          position: 'absolute',
          right: 28,
          bottom: 24,
          padding: '8px 18px',
          borderRadius: 999,
          background: 'rgba(0,44,65,0.85)',
          color: '#fff',
          fontSize: 22,
          fontWeight: 600,
        }}
      >
        Design preview · the app is being built
      </div>
    </AbsoluteFill>
  );
};

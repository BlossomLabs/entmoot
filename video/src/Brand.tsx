import React from 'react';
import { AbsoluteFill, Img, staticFile } from 'remotion';
import { Logo } from './icons';
import { C, SANS } from './theme';

// Still images for listings: the logo on its own, and a cover card.

export const LogoImage: React.FC = () => (
  <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
    <Logo size={512} />
  </AbsoluteFill>
);

// Drawn at 1280×720 and rendered with --scale=0.5, so text stays crisp at 640×360.
export const Cover: React.FC = () => (
  <AbsoluteFill style={{ background: C.bg, fontFamily: SANS, color: C.ink, overflow: 'hidden' }}>
    <div style={{ position: 'absolute', left: 64, top: 0, bottom: 0, width: 640, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 28 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
        <Logo size={88} />
        <span style={{ fontWeight: 700, fontSize: 84 }}>entmoot</span>
      </div>
      <div style={{ fontWeight: 700, fontSize: 38, lineHeight: 1.2 }}>
        Names nobody can hijack.
        <br />
        <span style={{ color: C.blue }}>Apps someone is paid to check.</span>
      </div>
      <div style={{ fontSize: 24, color: C.ink2, lineHeight: 1.4, width: 520 }}>AI agents review DAppNode releases. ENS names on Arbitrum, proven on Ethereum.</div>
    </div>
    <div
      style={{
        position: 'absolute',
        left: 760,
        top: 90,
        width: 1100,
        height: 760,
        borderRadius: 24,
        overflow: 'hidden',
        boxShadow: '0 30px 80px rgba(0,44,65,0.22)',
        border: `1px solid ${C.line}`,
        transform: 'rotate(-4deg)',
      }}
    >
      <Img src={staticFile('shots/Version.png')} style={{ width: 1920, transform: 'scale(0.62) translate(-70px, -1360px)', transformOrigin: '0 0' }} />
    </div>
  </AbsoluteFill>
);

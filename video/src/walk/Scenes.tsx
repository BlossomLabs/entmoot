import React from 'react';
import { AbsoluteFill, useCurrentFrame } from 'remotion';
import { Logo } from '../icons';
import { Label, Tech } from '../parts';
import { Screen } from '../Screen';
import { C, SANS, pop, ramp, rise } from '../theme';
import { FPS } from '../timing';

// Beats 7–13: the app, shown with screenshots of the Entmoot design. Cues are seconds into each
// beat's voice clip; boxes are pixels of the screenshot (public/shots, 1920 px wide).

// "This is Entmoot. It's designed, and we're building it next."
export const W7Home: React.FC = () => (
  <Screen shot="Main" height={1770} cams={[{ at: 0, cx: 960, cy: 540, z: 1 }, { at: 0.2, cx: 960, cy: 760, z: 1, dur: 3.4 }]} />
);

// "Every DappNode package is already here, copied from where DappNode publishes today. Each one
// shows its versions and which is the latest."
export const W8Packages: React.FC = () => {
  const frame = useCurrentFrame();
  const second = frame >= Math.round(5.0 * FPS);
  return second ? (
    <AbsoluteFill>
      <Screen
        shot="Package"
        height={1680}
        enterAt={5.0}
        cams={[{ at: 0, cx: 960, cy: 600, z: 1 }]}
        marks={[
          { from: 5.3, to: 6.85, x: 97, y: 490, w: 1234, h: 795, note: 'each version is its own ENS name · its contenthash is set once' },
          { from: 6.87, x: 262, y: 404, w: 640, h: 44, note: 'tags move: latest, quickbeam (unreleased)' },
        ]}
      />
    </AbsoluteFill>
  ) : (
    <Screen
      shot="Packages"
      height={1950}
      cams={[{ at: 0, cx: 960, cy: 540, z: 1 }, { at: 2.6, cx: 960, cy: 800, z: 1, dur: 2.2 }]}
      marks={[{ from: 1.2, x: 96, y: 376, w: 1730, h: 73, note: 'mirror bot: Aragon APM (Ethereum) → Arbitrum, every 10 minutes' }]}
    />
  );
};

// "Each version shows who reviewed it, what they said, and how long the bounty covers it. A review
// is an opinion. It never changes what the name points to."
export const W9Version: React.FC = () => (
  <Screen
    shot="Version"
    height={3450}
    cams={[
      { at: 0, cx: 960, cy: 540, z: 1 },
      { at: 0.1, cx: 960, cy: 1580, z: 1, dur: 1.0 },
      { at: 7.95, cx: 960, cy: 2880, z: 1, dur: 1.0 },
    ]}
    marks={[
      { from: 0.9, to: 2.17, x: 134, y: 1478, w: 710, h: 117, note: 'ERC-8004 agent · approved by the BountyPool' },
      { from: 2.17, to: 3.3, x: 860, y: 1505, w: 340, h: 85, note: 'ReviewRegistry attestation: Pass' },
      { from: 3.3, to: 5.83, x: 1223, y: 1505, w: 250, h: 85, note: '90 days of coverage · up to 30 USDC per bug (demo caps)', noteRight: true },
      { from: 5.83, to: 7.95, x: 1428, y: 1410, w: 362, h: 42, note: 'read from Arbitrum · outside the proof', noteRight: true },
      { from: 8.8, x: 96, y: 2466, w: 1729, h: 844, note: 'what the name points to: Colibri light client + storage proof + IPFS CID' },
    ]}
  />
);

// "Anyone can ask for a review: pick a reviewer, pay a dollar from your wallet, and the verdict
// arrives a few minutes later."
export const W10Request: React.FC = () => (
  <Screen
    shot="RequestReview"
    height={1770}
    cams={[{ at: 0, cx: 960, cy: 540, z: 1 }, { at: 2.9, cx: 960, cy: 980, z: 1 }]}
    marks={[
      { from: 1.96, to: 3.07, x: 134, y: 487, w: 1103, h: 115, note: 'ERC-8004 reviewers · the bounty covers approved ones' },
      { from: 3.07, to: 4.48, x: 134, y: 843, w: 1103, h: 157, note: 'x402 · EIP-3009 signature · USDC on Arbitrum One' },
      { from: 4.48, x: 134, y: 1017, w: 1103, h: 423, note: 'IPFS → checks → Claude → report pinned → ReviewRegistry.attest' },
    ]}
  />
);

// "Found a problem? The bounty page says what counts, and you can file a claim without making the
// bug public."
export const W11Bounty: React.FC = () => (
  <Screen
    shot="Bounty"
    height={2460}
    cams={[{ at: 0, cx: 960, cy: 540, z: 1 }, { at: 1.3, cx: 960, cy: 780, z: 1 }, { at: 3.5, cx: 960, cy: 1340, z: 1 }]}
    marks={[
      { from: 1.43, to: 3.6, x: 97, y: 633, w: 1726, h: 464, note: 'only what a careful reviewer could have caught that day' },
      { from: 3.6, x: 97, y: 1141, w: 1726, h: 481, note: 'BountyPool.claim(releaseHash, keccak256(report)) · no deposit' },
    ]}
  />
);

// "If you own an ENS name with subnames on Arbitrum, switching to Entmoot takes two transactions.
// And if a change can't wait, you can make it show up on Ethereum right away."
export const W12Names: React.FC = () => {
  const frame = useCurrentFrame();
  return frame >= Math.round(6.5 * FPS) ? (
    <Screen
      shot="Emergency"
      height={1770}
      enterAt={6.5}
      cams={[{ at: 0, cx: 960, cy: 600, z: 1 }, { at: 8.0, cx: 960, cy: 900, z: 1 }]}
      marks={[
        { from: 6.9, to: 8.33, x: 97, y: 735, w: 1234, h: 208, note: 'temporary override on Ethereum · up to 7 days' },
        { from: 8.33, x: 134, y: 1212, w: 347, h: 66, note: 'holder proven through the gateway · same change saved on Arbitrum' },
      ]}
    />
  ) : (
    <Screen
      shot="Setup"
      height={1830}
      cams={[{ at: 0, cx: 960, cy: 540, z: 1 }, { at: 3.3, cx: 960, cy: 1290, z: 1 }]}
      marks={[
        { from: 0.4, to: 3.48, x: 1376, y: 418, w: 447, h: 267, note: "Durin's L1Resolver (one signer) → UnruggableDurinResolver", noteRight: true },
        { from: 3.48, x: 97, y: 1460, w: 1234, h: 302, note: 'existing Durin L2Registry · nothing moves on Arbitrum' },
      ]}
    />
  );
};

// "Entmoot: names nobody can hijack, and apps someone is paid to check."
export const W13End: React.FC = () => {
  const frame = useCurrentFrame();
  const logo = pop(frame, 0);
  const a = ramp(frame, 0.69);
  const b = ramp(frame, 2.41);
  const tech = ramp(frame, 3.4);
  return (
    <AbsoluteFill style={{ background: C.bg, fontFamily: SANS, color: C.ink, alignItems: 'center', justifyContent: 'center', gap: 36, opacity: ramp(frame, 0, 0.2) }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 28, transform: `scale(${logo})` }}>
        <Logo size={130} />
        <span style={{ fontWeight: 700, fontSize: 120 }}>entmoot</span>
      </div>
      <div style={{ textAlign: 'center' }}>
        <Label size={56} style={{ ...rise(a) }}>Names nobody can hijack.</Label>
        <Label size={56} color={C.blue} style={{ ...rise(b) }}>Apps someone is paid to check.</Label>
      </div>
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', justifyContent: 'center', maxWidth: 1500, ...rise(tech, 14) }}>
        {['Durin', 'ENSv2 on Arbitrum', 'Unruggable Gateways', 'x402', 'ERC-8004', 'Claude'].map((t) => (
          <Tech key={t} style={{ fontSize: 26 }}>{t}</Tech>
        ))}
      </div>
    </AbsoluteFill>
  );
};

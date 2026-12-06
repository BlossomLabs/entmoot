import React from 'react';
import { useCurrentFrame } from 'remotion';
import { Agent, Box, Check, Chain, Coin, Doc, Person } from '../icons';
import { Arrow, Card, Label, Node, Pill, Slide, Tech } from '../parts';
import { C, mix, pop, ramp } from '../theme';

// "Anyone can hire a reviewer agent for a release and pay it about a dollar, using x402. The agent
// downloads the release, makes sure it's the real one, and looks for the usual dangers: leaked
// secrets, open ports, too much access to your machine, known security holes. Then it publishes a
// report and records its verdict on-chain."
const DANGERS: [string, string, number][] = [
  ['Leaked secrets', 'every file and image layer', 11.02],
  ['Open ports', 'compose vs. what the manifest discloses', 12.1],
  ['Too much access to your machine', 'privileged mode, host mounts', 13.31],
  ['Known security holes', 'syft + grype · CVEs public before the review', 15.05],
];

export const S3Review: React.FC = () => {
  const frame = useCurrentFrame();
  const you = ramp(frame, 0.1);
  const agent = pop(frame, 0.9);
  const agentTech = ramp(frame, 1.6);
  const pay = ramp(frame, 2.6, 1.6);
  const payTech = ramp(frame, 3.4);
  const release = pop(frame, 5.76);
  const pull = ramp(frame, 6.0, 0.7);
  const real = pop(frame, 7.59);
  const looks = ramp(frame, 9.11);
  const claude = ramp(frame, 16.2);
  const out = pop(frame, 16.96);
  const chain = pop(frame, 18.4);
  return (
    <Slide kicker="Agents that check releases" title="Hire a reviewer for about a dollar">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24, height: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', height: 300, paddingTop: 10 }}>
          <Node style={{ width: 200, opacity: you }} icon={<Person size={110} />} label="You" />
          <div style={{ position: 'relative', width: 360, marginTop: 36, opacity: you }}>
            <Arrow width={360} t={pay} />
            <div style={{ position: 'absolute', top: -84, left: mix(-10, 290, pay), opacity: pay > 0 && pay < 1 ? 1 : 0 }}>
              <Coin size={64} />
            </div>
            <div style={{ position: 'absolute', top: 56, width: 360, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
              <span style={{ opacity: ramp(frame, 2.6) }}><Pill bg={C.amberBg}>$1 · x402</Pill></span>
              <span style={{ opacity: payTech }}><Tech>USDC · Arbitrum · EIP-3009</Tech></span>
            </div>
          </div>
          <div style={{ width: 300, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, opacity: agent, transform: `scale(${mix(0.7, 1, agent)})` }}>
            <div style={{ position: 'relative' }}>
              <Agent size={120} />
              {pay >= 1 && <div style={{ position: 'absolute', right: -18, top: -6, transform: `scale(${pop(frame, 4.2)})` }}><Coin size={50} /></div>}
            </div>
            <Label>Reviewer agent</Label>
            <span style={{ opacity: agentTech }}><Tech>ERC-8004 identity</Tech></span>
          </div>
          <div style={{ opacity: release, marginTop: 36 }}>
            <Arrow width={240} t={pull} flip />
          </div>
          <div style={{ position: 'relative', width: 330, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, opacity: release, transform: `scale(${mix(0.7, 1, release)})` }}>
            <Box size={110} color={C.blue} />
            <div style={{ position: 'absolute', right: 70, top: -8, transform: `scale(${real})` }}><Check size={54} /></div>
            <Label>The release</Label>
            <span style={{ opacity: real }}><Pill bg={C.greenBg} color={C.green} style={{ fontSize: 26 }}>the real one</Pill></span>
            <span style={{ opacity: real }}><Tech>IPFS · every block hashed vs. its CID</Tech></span>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 32, flex: 1 }}>
          <Card style={{ flex: 1.75, opacity: looks, padding: '22px 30px' }}>
            <Label size={26} weight={500} color={C.ink2} style={{ marginBottom: 10 }}>Looks for the usual dangers</Label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {DANGERS.map(([d, tech, at]) => {
                const t = pop(frame, at);
                return (
                  <div key={d} style={{ display: 'flex', alignItems: 'center', gap: 14, opacity: t, transform: `translateX(${(1 - t) * 24}px)` }}>
                    <Check size={36} color={C.blue} />
                    <Label size={28}>{d}</Label>
                    <Tech style={{ fontSize: 19, padding: '3px 10px' }}>{tech}</Tech>
                  </div>
                );
              })}
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, opacity: claude, transform: `translateX(${(1 - claude) * 24}px)` }}>
                <Agent size={36} color={C.purple} />
                <Label size={28}>Claude reviews the changes</Label>
                <Tech style={{ fontSize: 19, padding: '3px 10px' }}>diff vs. the previous version</Tech>
              </div>
            </div>
          </Card>
          <Card tone="green" style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 16, opacity: out, transform: `scale(${mix(0.85, 1, out)})`, padding: '22px 30px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
              <Doc size={56} color={C.green} />
              <Label size={32}>Public report</Label>
            </div>
            <Tech style={{ alignSelf: 'flex-start' }}>JSON + Markdown, pinned to IPFS</Tech>
            <div style={{ display: 'flex', alignItems: 'center', gap: 18, marginTop: 8, opacity: chain }}>
              <Chain size={56} color={C.green} />
              <Label size={32}>Verdict recorded on-chain</Label>
            </div>
            <Tech style={{ alignSelf: 'flex-start', opacity: chain }}>ReviewRegistry.attest(…, Pass)</Tech>
          </Card>
        </div>
      </div>
    </Slide>
  );
};

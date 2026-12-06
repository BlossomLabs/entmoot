import React from 'react';
import { useCurrentFrame } from 'remotion';
import { Agent, Bug, Check, Coin, Person, Shield } from '../icons';
import { Card, Label, Pill, Slide, Tech } from '../parts';
import { C, mix, pop, ramp, rise } from '../theme';

// "If an approved agent says a release is fine, a bug bounty covers it for ninety days. Whoever
// finds a problem the agent missed gets paid, and the agent's reputation drops on ERC-8004.
// Agents that keep getting it right build a public track record."
const SEGMENTS = 10;

export const S4Bounty: React.FC = () => {
  const frame = useCurrentFrame();
  const pass = pop(frame, 0.1);
  const passTech = ramp(frame, 0.9);
  const cover = ramp(frame, 2.69);
  const days = ramp(frame, 3.0, 1.7);
  const hunter = pop(frame, 5.13);
  const paid = pop(frame, 6.3);
  const hunterTech = ramp(frame, 6.0);
  const rep = ramp(frame, 7.61);
  const drop = ramp(frame, 8.7, 0.5);
  const climb = ramp(frame, 11.11, 2.2);
  const score = Math.round(mix(mix(6, 4, drop), 9, climb));
  const flashRed = drop > 0 && climb === 0;
  return (
    <Slide kicker="The bug bounty" title="A bounty backs every approved review">
      <div style={{ display: 'flex', gap: 40, height: '100%' }}>
        <Card tone="green" style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 22 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 20, opacity: pass, transform: `scale(${mix(0.85, 1, pass)})` }}>
            <Agent size={84} />
            <div>
              <Label size={26} weight={500} color={C.ink2}>Approved agent says</Label>
              <Label size={40} color={C.green}>Looks fine</Label>
            </div>
          </div>
          <Tech style={{ alignSelf: 'flex-start', opacity: passTech }}>Pass · reviewer approved by the pool</Tech>
          <div style={{ marginTop: 20, ...rise(cover) }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <Shield size={64} />
              <Label size={34}>Bug bounty</Label>
            </div>
            <div style={{ marginTop: 18, height: 26, borderRadius: 13, background: '#fff', border: `3px solid #BFE3D1`, overflow: 'hidden' }}>
              <div style={{ width: `${days * 100}%`, height: '100%', background: C.green }} />
            </div>
            <Label size={30} weight={500} color={C.ink2} style={{ marginTop: 12 }}>Covered for {Math.round(days * 90)} days</Label>
            <Tech style={{ marginTop: 12 }}>BountyPool · USDC · owned by a Safe</Tech>
          </div>
        </Card>
        <Card tone="amber" style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 22, ...rise(hunter) }}>
          <div style={{ position: 'relative', width: 150, height: 130 }}>
            <div style={{ position: 'absolute', left: 0, top: 0 }}><Person size={120} /></div>
            <div style={{ position: 'absolute', right: -20, bottom: -6, transform: `scale(${hunter})` }}><Bug size={72} /></div>
          </div>
          <Label size={34} style={{ textAlign: 'center' }}>Someone finds what the agent missed</Label>
          <Tech style={{ opacity: hunterTech }}>only a hash of the report goes on-chain</Tech>
          <div style={{ transform: `scale(${paid})` }}>
            <Pill bg="#fff" color={C.ink} style={{ fontSize: 32 }}><Coin size={44} /> Gets paid</Pill>
          </div>
          <Tech style={{ opacity: paid }}>caps: critical · high · medium</Tech>
        </Card>
        <Card style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 24, ...rise(rep) }}>
          <Label size={26} weight={500} color={C.ink2}>Reputation · ERC-8004</Label>
          <div style={{ display: 'flex', gap: 8 }}>
            {Array.from({ length: SEGMENTS }, (_, i) => (
              <div
                key={i}
                style={{
                  flex: 1,
                  height: 64,
                  borderRadius: 10,
                  background: i < score ? (flashRed ? C.red : C.blue) : C.soft,
                  border: `2px solid ${i < score ? 'transparent' : C.line}`,
                }}
              />
            ))}
          </div>
          <div style={{ position: 'relative', height: 150 }}>
            <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', gap: 12, opacity: drop * (1 - climb) }}>
              <Label size={34} color={C.red}>▼ Missed a bug</Label>
              <Tech style={{ alignSelf: 'flex-start' }}>giveFeedback(agent, −100)</Tech>
            </div>
            <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', gap: 12, opacity: climb }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                <Check size={44} />
                <Label size={32} color={C.green}>Clean reviews: a public track record</Label>
              </div>
              <Tech style={{ alignSelf: 'flex-start' }}>+100 after 90 clean days</Tech>
            </div>
          </div>
        </Card>
      </div>
    </Slide>
  );
};

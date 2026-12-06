import React from 'react';
import { useCurrentFrame } from 'remotion';
import { Chain, Check, Doc, Server } from '../icons';
import { Arrow, Card, Label, Pill, Slide, Tech } from '../parts';
import { C, mix, pop, ramp, rise } from '../theme';

// "And Ethereum doesn't take anyone's word for what those names say. It checks a proof against
// Arbitrum's own data. No admin, no key. Anyone can run the server that delivers the proof, and
// the worst it can do is stop answering."
export const S6Proof: React.FC = () => {
  const frame = useCurrentFrame();
  const eth = pop(frame, 0.1);
  const ask = ramp(frame, 0.6);
  const sides = ramp(frame, 1.6);
  const sideTech = ramp(frame, 2.4);
  const travel = ramp(frame, 3.6, 1.8);
  const ok = pop(frame, 5.4);
  const noAdmin = pop(frame, 6.14);
  const noKey = pop(frame, 6.9);
  const many = ramp(frame, 8.1, 0.6);
  const off = ramp(frame, 11.03, 0.5);
  const offline = off > 0;
  // The proof goes from Arbitrum (right) through the gateway (middle) to Ethereum (left).
  const docX = mix(1290, 150, travel);
  const col: React.CSSProperties = { width: 380, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 };
  return (
    <Slide kicker="Proof, not trust" title="Ethereum checks the answer itself">
      <div style={{ position: 'relative', height: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', height: 400 }}>
          <div style={{ ...col, position: 'relative', opacity: eth, transform: `scale(${mix(0.8, 1, eth)})` }}>
            <Chain size={130} />
            <Label>Ethereum</Label>
            <span style={{ opacity: sideTech }}><Tech>UnruggableDurinResolver</Tech></span>
            <span style={{ opacity: sideTech }}><Tech>serves Durin names too</Tech></span>
            <div style={{ position: 'absolute', left: 230, top: -46, opacity: ask * (1 - travel) }}>
              <Pill bg={C.soft} style={{ fontSize: 26, whiteSpace: 'nowrap' }}>What does this name say?</Pill>
            </div>
            <div style={{ position: 'absolute', right: 90, top: -6, transform: `scale(${ok * (1 - off)})` }}>
              <Check size={60} />
            </div>
          </div>
          <div style={{ opacity: sides, marginTop: 46 }}><Arrow width={150} t={sides} flip color={C.mute} dashed={offline} /></div>
          <div style={{ ...col, opacity: sides }}>
            <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: 130 }}>
              {[0, 1, 2].map((i) => (
                <div key={i} style={{ opacity: i === 0 ? 1 : many, transform: `scale(${i === 0 ? 1 : mix(0.4, 0.8, many)})`, marginLeft: i === 0 ? 0 : -16 }}>
                  <Server size={i === 0 ? 120 : 100} color={offline ? C.mute : C.ink} />
                </div>
              ))}
            </div>
            <Label color={offline ? C.red : C.ink}>{offline ? 'Offline: no answer' : 'Gateway'}</Label>
            <span style={{ opacity: sideTech }}><Tech>Unruggable Gateways · CCIP-Read</Tech></span>
            <span style={{ opacity: many }}><Tech style={offline ? { color: C.red } : undefined}>{offline ? 'never a wrong one' : 'anyone can run one'}</Tech></span>
          </div>
          <div style={{ opacity: sides, marginTop: 46 }}><Arrow width={150} t={sides} flip /></div>
          <div style={{ ...col, ...rise(sides) }}>
            <Chain size={130} color={C.blue} />
            <Label>Arbitrum</Label>
            <span style={{ opacity: sideTech }}><Tech>storage proof of the record</Tech></span>
            <span style={{ opacity: sideTech }}><Tech>state root posted to L1 (BoLD)</Tech></span>
          </div>
        </div>
        <div style={{ position: 'absolute', top: 30, left: docX, opacity: travel > 0 && travel < 1 ? 1 : 0 }}>
          <Doc size={70} color={C.green} />
        </div>
        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, display: 'flex', gap: 24, alignItems: 'center' }}>
          <Card tone="green" style={{ display: 'flex', alignItems: 'center', gap: 18, padding: '20px 30px', ...rise(ok) }}>
            <Check size={44} />
            <Label size={30}>Checked against Arbitrum's own data</Label>
          </Card>
          <div style={{ transform: `scale(${noAdmin})` }}><Pill bg={C.ink} color="#fff" style={{ fontSize: 30, padding: '16px 30px' }}>No admin</Pill></div>
          <div style={{ transform: `scale(${noKey})` }}><Pill bg={C.ink} color="#fff" style={{ fontSize: 30, padding: '16px 30px' }}>No key</Pill></div>
          <Tech style={{ opacity: noKey }}>no upgrades · no ecrecover</Tech>
        </div>
      </div>
    </Slide>
  );
};

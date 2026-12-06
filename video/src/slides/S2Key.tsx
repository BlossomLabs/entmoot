import React from 'react';
import { useCurrentFrame } from 'remotion';
import { Chain, Key } from '../icons';
import { Arrow, Card, Label, Node, Pill, Slide, Tech } from '../parts';
import { C, mix, pop, ramp, rise } from '../theme';

// "There's a second problem. Many ENS names live on cheaper networks, and Ethereum trusts a single
// key to say what they point to. Whoever holds that key can redirect them all."
const NAMES = ['alice.example.eth', 'shop.example.eth', 'pay.example.eth'];

export const S2Key: React.FC = () => {
  const frame = useCurrentFrame();
  const sides = ramp(frame, 1.7);
  const sidesTech = ramp(frame, 2.6);
  const names = (i: number) => pop(frame, 2.0 + i * 0.25);
  const key = pop(frame, 4.3);
  const keyTech = ramp(frame, 5.3);
  const arrows = ramp(frame, 4.3, 0.8);
  const bad = ramp(frame, 7.6, 0.35);
  const badTech = ramp(frame, 8.4);
  const keyColor = bad > 0.5 ? C.red : C.ink;
  return (
    <Slide kicker="A second problem" title="One key decides where names point">
      <div style={{ display: 'flex', alignItems: 'center', height: '100%', gap: 24 }}>
        <div style={{ width: 300, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, ...rise(sides) }}>
          <Node icon={<Chain size={130} />} label="Ethereum" sub="what wallets ask" />
          <div style={{ opacity: sidesTech }}><Tech>ENS via CCIP-Read</Tech></div>
        </div>
        <Arrow width={130} t={arrows} flip color={keyColor} />
        <div style={{ width: 330, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16, opacity: key, transform: `scale(${mix(0.6, 1, key)})` }}>
          <div style={{ transform: `rotate(${bad * -12}deg)`, width: 150, height: 150, borderRadius: 75, background: bad > 0.5 ? C.redBg : C.soft, display: 'grid', placeItems: 'center', border: `4px solid ${keyColor}` }}>
            <Key size={96} color={keyColor} />
          </div>
          <Label color={keyColor}>One signing key</Label>
          <div style={{ opacity: keyTech, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
            <Tech>Durin's L1Resolver</Tech>
            <Tech>accepts what NameStone's key signs</Tech>
          </div>
        </div>
        <Arrow width={130} t={arrows} flip color={keyColor} />
        <Card style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 18, ...rise(sides) }}>
          <Label size={30}>Durin subnames on an L2</Label>
          <div style={{ opacity: sidesTech, marginTop: -6 }}><Tech>Durin L2Registry · Base, OP, Arbitrum…</Tech></div>
          {NAMES.map((n, i) => (
            <div key={n} style={{ display: 'flex', alignItems: 'center', gap: 16, opacity: names(i), transform: `translateX(${(1 - names(i)) * 30}px)` }}>
              <Pill bg={C.blueBg} color={C.ink} style={{ fontSize: 28 }}>{n}</Pill>
              <span style={{ whiteSpace: 'nowrap', fontSize: 30, fontWeight: 600, color: bad > 0.5 ? C.red : C.green, opacity: arrows }}>
                → {bad > 0.5 ? 'someone else' : 'its owner'}
              </span>
            </div>
          ))}
          <div style={{ opacity: badTech }}><Tech style={{ color: C.red, background: C.redBg, borderColor: '#F4C0BB' }}>the key and the gateway URL can be swapped any time</Tech></div>
        </Card>
      </div>
    </Slide>
  );
};

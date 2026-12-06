import React from 'react';
import { useCurrentFrame } from 'remotion';
import { Coin, Key, Lock, Person } from '../icons';
import { Card, Label, Pill, Slide, Tech } from '../parts';
import { C, mix, pop, ramp, rise } from '../theme';

// "Every release gets its own ENS name, kept on Arbitrum, where changes cost cents. Once a version
// is published, nobody can change it. If a package owner loses their key, the name can be
// recovered, unless that power was given up for good."
const RELEASES = ['v3-0-27', 'v3-0-28', 'v3-0-29'];

export const S5Names: React.FC = () => {
  const frame = useCurrentFrame();
  const pkg = pop(frame, 0.1);
  const rel = (i: number) => pop(frame, 0.5 + i * 0.3);
  const arb = ramp(frame, 2.5);
  const cents = pop(frame, 3.9);
  const mirror = ramp(frame, 4.6);
  const lock = ramp(frame, 8.11, 0.5);
  const owner = ramp(frame, 9.6);
  const lost = ramp(frame, 9.96, 0.6);
  const recovered = pop(frame, 12.05);
  const forGood = pop(frame, 13.3);
  return (
    <Slide kicker="Names nobody can hijack" title="Every release is its own ENS name">
      <div style={{ display: 'flex', gap: 40, height: '100%' }}>
        <Card style={{ flex: 1.25, display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, ...rise(arb, 12) }}>
            <Pill bg={C.blueBg} color={C.blue}>On Arbitrum</Pill>
            <Tech>ENSv2 PermissionedRegistry</Tech>
            <div style={{ marginLeft: 'auto', transform: `scale(${cents})` }}>
              <Pill bg={C.amberBg}><Coin size={36} /> cents a change</Pill>
            </div>
          </div>
          <div style={{ marginTop: 26, opacity: pkg, transform: `scale(${mix(0.85, 1, pkg)})`, transformOrigin: 'left center' }}>
            <Pill bg={C.ink} color="#fff" style={{ fontSize: 30, padding: '14px 28px' }}>prysm.dnp.dappnode.blossomlabs.eth</Pill>
          </div>
          <div style={{ marginLeft: 60, borderLeft: `4px solid ${C.line}`, paddingLeft: 36, display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 16 }}>
            {RELEASES.map((r, i) => (
              <div key={r} style={{ display: 'flex', alignItems: 'center', gap: 18, opacity: rel(i), transform: `translateX(${(1 - rel(i)) * 24}px)` }}>
                <Pill bg={C.soft} style={{ fontSize: 28 }}>{r}</Pill>
                <div style={{ opacity: lock, transform: `scale(${mix(0.6, 1, lock)})` }}>
                  <Lock size={42} color={C.ink} open={1 - lock} />
                </div>
                {i === RELEASES.length - 1 && <Pill bg={C.blueBg} color={C.blue} style={{ fontSize: 24 }}>latest</Pill>}
              </div>
            ))}
          </div>
          <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Label size={28} weight={500} color={C.ink2} style={{ opacity: lock }}>Published releases can never change; tags can move</Label>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <Tech style={{ opacity: lock }}>PackageController: contenthash set once</Tech>
              <Tech style={{ opacity: mirror }}>3,100+ versions mirrored from Aragon APM</Tech>
            </div>
          </div>
        </Card>
        <Card style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 20, ...rise(owner) }}>
          <Label size={26} weight={500} color={C.ink2}>The package owner</Label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
            <Person size={90} />
            <div style={{ position: 'relative', width: 90, height: 90, flexShrink: 0 }}>
              <div style={{ position: 'absolute', inset: 0, opacity: 1 - lost, transform: `translateY(${lost * 40}px) rotate(${lost * 40}deg)` }}>
                <Key size={90} color={C.red} />
              </div>
              <div style={{ position: 'absolute', inset: 0, opacity: recovered, transform: `scale(${recovered})` }}>
                <Key size={90} color={C.green} />
              </div>
            </div>
            <Label size={34} color={recovered > 0.5 ? C.green : C.red} style={{ opacity: lost }}>
              {recovered > 0.5 ? 'New key: name recovered' : 'Lost their key'}
            </Label>
          </div>
          <Tech style={{ alignSelf: 'flex-start', opacity: recovered }}>parent registry: unregister + register again</Tech>
          <Card tone="grey" style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 12, opacity: forGood, transform: `translateY(${(1 - forGood) * 20}px)` }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 22 }}>
              <Lock size={56} color={C.purple} />
              <Label size={30}>Unless that power was given up for good</Label>
            </div>
            <Tech style={{ alignSelf: 'flex-start' }}>emancipated: the parent renounces its roles</Tech>
          </Card>
        </Card>
      </div>
    </Slide>
  );
};

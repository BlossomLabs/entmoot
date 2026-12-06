import React from 'react';
import { useCurrentFrame } from 'remotion';
import { Agent, Box, Bug, Coin, Logo, Person } from '../icons';
import { Card, Label, Pill, Slide, Tech } from '../parts';
import { C, mix, pop, ramp, rise } from '../theme';

// "When you install an app on your DappNode, who checked it? Usually nobody but the person who
// published it. Entmoot pays AI agents to check every release, and pays people to catch what the
// agents miss."
export const S1Problem: React.FC = () => {
  const frame = useCurrentFrame();
  const app = pop(frame, 0.1);
  const appTech = ramp(frame, 0.8);
  const who = ramp(frame, 3.35);
  const whoTech = ramp(frame, 4.9);
  const entmoot = ramp(frame, 7.95);
  const agents = pop(frame, 8.3);
  const agentsTech = ramp(frame, 9.4);
  const people = pop(frame, 11.42);
  const peopleTech = ramp(frame, 12.2);
  return (
    <Slide kicker="The problem" title="Who checked this app?" titleAt={1.6}>
      <div style={{ display: 'flex', gap: 80, height: '100%' }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 36 }}>
          <Card style={{ display: 'flex', flexDirection: 'column', gap: 18, transform: `scale(${mix(0.9, 1, app)})`, opacity: app }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 32 }}>
              <div style={{ width: 120, height: 120, borderRadius: 28, background: C.blueBg, display: 'grid', placeItems: 'center' }}>
                <Box size={80} color={C.blue} />
              </div>
              <div style={{ flex: 1 }}>
                <Label size={44}>prysm</Label>
                <Label size={28} weight={500} color={C.ink2}>DAppNode package</Label>
              </div>
              <Pill color="#fff" bg={C.blue} style={{ fontSize: 30, padding: '16px 34px' }}>Install</Pill>
            </div>
            <div style={{ opacity: appTech }}>
              <Tech>published through Aragon APM · dnp.dappnode.eth</Tech>
            </div>
          </Card>
          <Card tone="red" style={{ display: 'flex', flexDirection: 'column', gap: 16, ...rise(who) }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 28 }}>
              <Person size={72} color={C.red} />
              <div>
                <Label size={26} weight={500} color={C.ink2}>Checked by</Label>
                <Label size={40} color={C.red}>Only its publisher</Label>
              </div>
            </div>
            <div style={{ opacity: whoTech }}>
              <Tech>no independent review · nobody paid to look</Tech>
            </div>
          </Card>
        </div>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 36 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, height: 40, ...rise(entmoot, 12) }}>
            <Logo size={40} />
            <Label size={32}>With Entmoot</Label>
          </div>
          <Card tone="blue" style={{ display: 'flex', flexDirection: 'column', gap: 16, opacity: agents, transform: `translateX(${(1 - agents) * 60}px)` }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 28 }}>
              <Agent size={84} />
              <Label size={38}>AI agents are paid to check every release</Label>
            </div>
            <div style={{ opacity: agentsTech }}>
              <Tech>ERC-8004 agents · hired per review with x402</Tech>
            </div>
          </Card>
          <Card tone="amber" style={{ display: 'flex', flexDirection: 'column', gap: 16, opacity: people, transform: `translateX(${(1 - people) * 60}px)` }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 28 }}>
              <div style={{ position: 'relative', width: 84, height: 84, flexShrink: 0 }}>
                <Bug size={72} />
                <div style={{ position: 'absolute', right: -14, bottom: -10 }}><Coin size={44} /></div>
              </div>
              <Label size={38}>People are paid to catch what they miss</Label>
            </div>
            <div style={{ opacity: peopleTech }}>
              <Tech>USDC bug bounty on Arbitrum One</Tech>
            </div>
          </Card>
        </div>
      </div>
    </Slide>
  );
};

import React from 'react';
import { AbsoluteFill, Audio, Sequence, staticFile } from 'remotion';
import { S1Problem } from './slides/S1Problem';
import { S2Key } from './slides/S2Key';
import { S3Review } from './slides/S3Review';
import { S4Bounty } from './slides/S4Bounty';
import { S5Names } from './slides/S5Names';
import { S6Proof } from './slides/S6Proof';
import { DURATION, START, f } from './timing';
import { W10Request, W11Bounty, W12Names, W13End, W7Home, W8Packages, W9Version } from './walk/Scenes';

const SCENES = [S1Problem, S2Key, S3Review, S4Bounty, S5Names, S6Proof, W7Home, W8Packages, W9Version, W10Request, W11Bounty, W12Names, W13End];

export const Video: React.FC<{ voice: boolean }> = ({ voice }) => (
  <AbsoluteFill style={{ background: '#fff' }}>
    {SCENES.map((Scene, i) => {
      const from = f(START[i]);
      const to = i + 1 < SCENES.length ? f(START[i + 1]) : DURATION;
      return (
        <Sequence key={i} from={from} durationInFrames={to - from}>
          <Scene />
          {voice && <Audio src={staticFile(`voiceover/${String(i + 1).padStart(2, '0')}.mp3`)} />}
        </Sequence>
      );
    })}
  </AbsoluteFill>
);

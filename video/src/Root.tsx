import React from 'react';
import { Composition } from 'remotion';
import { Cover, LogoImage } from './Brand';
import { Shot, SCALE } from './Shot';
import { Video } from './Video';
import { DURATION, FPS } from './timing';

export const Root: React.FC = () => (
  <>
    <Composition id="Entmoot" component={Video} durationInFrames={DURATION} fps={FPS} width={1920} height={1080} defaultProps={{ voice: true }} />
    <Composition id="EntmootSilent" component={Video} durationInFrames={DURATION} fps={FPS} width={1920} height={1080} defaultProps={{ voice: false }} />
    <Composition id="Logo" component={LogoImage} durationInFrames={1} fps={FPS} width={512} height={512} />
    <Composition id="Cover" component={Cover} durationInFrames={1} fps={FPS} width={1280} height={720} />
    <Composition
      id="Shot"
      component={Shot}
      durationInFrames={1}
      fps={FPS}
      width={1280 * SCALE}
      height={1080}
      defaultProps={{ page: 'Main', height: 1180 }}
      calculateMetadata={({ props }) => ({ height: Math.round(props.height * SCALE) })}
    />
  </>
);

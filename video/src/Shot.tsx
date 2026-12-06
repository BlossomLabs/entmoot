import React, { useState } from 'react';
import { AbsoluteFill, IFrame, continueRender, delayRender } from 'remotion';

// Captures one page of the Entmoot design (served locally) as a still, 1.5x for sharpness.
// Used to make public/shots/*.png; not part of the video itself.
export const SCALE = 1.5;

export const Shot: React.FC<{ page: string; height: number }> = ({ page }) => {
  const [handle] = useState(() => delayRender(`load ${page}`, { timeoutInMilliseconds: 60000 }));
  return (
    <AbsoluteFill style={{ background: '#F8F8F8' }}>
      <IFrame
        src={`http://localhost:4517/${page}.dc.html`}
        style={{ width: 1280, height: '100%', border: 0, transform: `scale(${SCALE})`, transformOrigin: '0 0' }}
        onLoad={() => setTimeout(() => continueRender(handle), 3000)}
      />
    </AbsoluteFill>
  );
};

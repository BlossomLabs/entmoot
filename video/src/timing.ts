// Every time comes from the voiceover. CLIPS are the lengths of public/voiceover/01–13.mp3
// (ffprobe), and GAP is the silence between clips in video/entmoot-voiceover.mp3, so the video
// lines up with that track. Cues inside a scene are seconds into its clip, taken from ffmpeg's
// silencedetect. The last scene holds for END_HOLD seconds after its clip.

export const FPS = 30;
export const GAP = 0.7;
export const CLIPS = [13.79, 10.03, 20.34, 14.21, 15.33, 13.24, 3.2, 8.27, 10.17, 6.55, 6.32, 10.77, 4.27];
export const END_HOLD = 2.5;

/** Start of each slide, in seconds from the top. */
export const START: number[] = [];
{
  let t = 0;
  for (const c of CLIPS) {
    START.push(t);
    t += c + GAP;
  }
}
export const TOTAL = START[START.length - 1] + CLIPS[CLIPS.length - 1] + END_HOLD;
export const DURATION = Math.ceil(TOTAL * FPS);

export const f = (seconds: number) => Math.round(seconds * FPS);

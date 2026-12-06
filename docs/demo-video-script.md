# Entmoot — demo video script

## Promise

For hackathon judges: Entmoot pays AI agents to check DAppNode apps before people install them, pays bug hunters for what the agents miss, and makes the apps' names impossible to hijack.

## Beats

| # | Visual | On-screen action | Narration | Starting state | Est. s | Core/cut |
|---|---|---|---|---|---|---|
| **The problem** |||||||
| 1 | Version page of the design, Reviews section | Zoom on the "Good to go" review and "covered by the bug bounty" | "When you install an app on your DAppNode, who checked it? Usually nobody but the person who published it. Entmoot pays AI agents to check every release, and pays people to catch what the agents miss." | Version board, scrolled to Reviews | 15 | core |
| 2 | Diagram A: Ethereum → one key → "names on a cheaper network" | The key turns red | "There's a second problem. Many ENS names live on cheaper networks, and Ethereum trusts a single key to say what they point to. Whoever holds that key can redirect them all." | Diagram A exported | 13 | core |
| **Agents that check releases** |||||||
| 3 | Diagram B: You → pay $1 (x402) → reviewer agent → report + verdict on-chain | Arrows light up in order; the checks appear as icons: secrets, open ports, machine access, known holes | "Anyone can hire a reviewer agent for a release and pay it about a dollar, using x402. The agent downloads the release, makes sure it's the real one, and looks for the usual dangers: leaked secrets, open ports, too much access to your machine, known security holes. Then it publishes a report and records its verdict on-chain." | Diagram B exported | 23 | core |
| 4 | Diagram C: verdict → bounty pool → bug hunter paid; reviewer's score goes down (ERC-8004) | Score counter drops, then rises for a clean review | "If an approved agent says a release is fine, a bug bounty covers it for ninety days. Whoever finds a problem the agent missed gets paid, and the agent's reputation drops on ERC-8004. Agents that keep getting it right build a public track record." | Diagram C exported | 18 | core |
| **Names nobody can hijack** |||||||
| 5 | Diagram D: a package with its versions as names on Arbitrum; one version gets a lock | The lock closes on a version | "Every release gets its own ENS name, kept on Arbitrum, where changes cost cents. Once a version is published, nobody can change it. If a package owner loses their key, the name can be recovered, unless that power was given up for good." | Diagram D exported | 17 | core |
| 6 | Diagram E: Ethereum checks a proof against Arbitrum; the server in between goes grey | The server goes offline; the answer stops but never changes | "And Ethereum doesn't take anyone's word for what those names say. It checks a proof against Arbitrum's own data. No admin, no key. Anyone can run the server that delivers the proof, and the worst it can do is stop answering." | Diagram E exported | 17 | core |
| **The app** |||||||
| 7 | Home page of the design | Slow pan | "This is Entmoot. It's designed, and we're building it next." | Home board, top | 5 | core |
| 8 | Packages page, then the prysm package | Scroll the list, open prysm | "Every DAppNode package is already here, copied from where DAppNode publishes today. Each one shows its versions and which is the latest." | Packages board, top | 10 | core |
| 9 | Version page, Reviews section | Zoom on the review row | "Each version shows who reviewed it, what they said, and how long the bounty covers it. A review is an opinion. It never changes what the name points to." | Version board, scrolled to Reviews | 12 | core |
| 10 | Request a review page | Pick reviewer → pay → "Reviewing…" | "Anyone can ask for a review: pick a reviewer, pay a dollar from your wallet, and the verdict arrives a few minutes later." | Request board, reviewer selected | 9 | core |
| 11 | Bug bounty page | Zoom on "Pays / Doesn't pay", then the claim form | "Found a problem? The bounty page says what counts, and you can file a claim without making the bug public." | Bounty board, top | 8 | core |
| 12 | Name setup page, then the emergency override page | Zoom on "Sign 2 transactions", then on the override duration | "If you own an ENS name with subnames on Arbitrum, switching to Entmoot takes two transactions. And if a change can't wait, you can make it show up on Ethereum right away." | Setup board; Emergency board | 12 | cuttable |
| **Close** |||||||
| 13 | Home page, logo | Hold 3 s | "Entmoot: names nobody can hijack, and apps someone is paid to check." | Home board, footer | 7 | core |

## Chapters

```
00:00 Who checked this app?
00:28 Agents that check releases
01:09 Names nobody can hijack
01:43 The app
```

## Cut plan

If it runs long, cut beat 12 (−12 s). Everything else is needed.

## Runtime

About 400 words of narration, so roughly 2:40 of speech. With scrolls, cuts and the final hold: **about 2:50**, well under the 4:00 cap.

## Recording brief

- **Source:** the "Entmoot — page designs" artifact, each page opened full size. Hide the browser bar and bookmarks, and turn off notifications.
- **Diagrams A–E** (beats 2–6) must be made first. Keep them simple: a few boxes, arrows and icons. Use few words.
- **Placeholders:** the design still shows `[ID]`, `[n]` and `[SAFE ADDRESS]`. Zoom past them, or fill them in first.
- **Don't claim** that the app is live, or that anything is deployed if it isn't.
- **Pronunciation:** x402 = "x four oh two", ERC-8004 = "E R C eighty oh four", ENS = "E N S".

## Description

> Entmoot pays AI agents to check DAppNode apps before you install them, pays bug hunters for what the agents miss, and records how good each agent is on ERC-8004. The apps' ENS names live on Arbitrum and are checked on Ethereum with proofs, not trusted keys.
>
> Source: [repo link]

## Voiceover

Generated with ElevenLabs voice Eric (`cjVigY5qzO86Huf0OWal`), model `eleven_multilingual_v2`. The exact text sent is in `video/public/voiceover/lines.json`.

- One clip per beat: `video/public/voiceover/01.mp3` … `13.mp3`.
- Full track: `video/entmoot-voiceover.mp3`, the clips in order with 0.7 s gaps: **2:26**.
- Audio files are ignored by git.

## Video

`video/` is a Remotion project that builds the whole video, timed to the voiceover clips (`video/src/timing.ts`, 0.7 s between clips, 2.5 s hold at the end):

- **Beats 1–6:** slides in the Entmoot design's style, with technical tags appearing on cue.
- **Beats 7–13:** screenshots of the design pages (`video/public/shots/`), with a slow camera, highlight boxes and technical notes, and a "Design preview" badge. Swap them for recordings of the real app once it's built.

```sh
cd video && bun install
bun run studio                     # preview
bun run render                     # out/entmoot.mp4, with voiceover
bunx remotion render src/index.ts EntmootSilent out/entmoot-silent.mp4   # without
```

If Remotion can't download its headless Chrome, pass `--browser-executable=<path to chrome-headless-shell>`. After regenerating a clip, update its length in `CLIPS` and the cues in that scene (`ffmpeg -i NN.mp3 -af silencedetect=noise=-35dB:d=0.25 -f null -`).

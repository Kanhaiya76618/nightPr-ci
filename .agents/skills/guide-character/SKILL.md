---
name: guide-character
description: How to build Glim, NightCrawler's 3D guide - a glow-worm whose seven glowing segments show the case's seven stages, whose moods follow crew events, and whose speech bubbles are only narration events with sources. Covers the guideState function, the 3D body with three and @react-three/fiber, the 2D SVG fallback, the first-visit tour, performance and accessibility. Use when writing ui/src/guide, the tour, or anything that makes Glim move or speak.
---

# Glim, the guide

Design and the reasons behind it: `docs/architecture.md` §20. This file covers how to build it.

## The rule that matters most

Glim never makes things up. Every bubble is a **narration event** from the stream
(`{ what, why, source: { type, ref, url, excerpt } }`), shown with its source link. No text is written
in the UI, and Glim makes no model calls. That is NightCrawler's honesty rule, applied to the mascot.

## 1. State: one pure function, tests first

```ts
type Mood = "idle" | "working" | "thinking" | "waiting" | "happy" | "sad" | "needsYou" | "alarmed" | "asleep" | "waking";
type SegmentGlow = "unlit" | "done" | "running" | "needsPerson" | "failed" | "skipped";
interface GuideState {
  mood: Mood;
  segments: readonly [SegmentGlow, SegmentGlow, SegmentGlow, SegmentGlow, SegmentGlow, SegmentGlow, SegmentGlow]; // trigger..deliver
  lamp: "normal" | "alert" | "amber";
  bubble?: { text: string; sourceUrl?: string; sourceLabel?: string };
}
export function guideState(prev: GuideState, event: CrewEvent): GuideState; // returns a new object, never mutates
```

Map events to state:
- Stage status events set `segments[i]`.
- The mood comes from the latest event:
  - `tirion.start` / `model.call` → `thinking`;
  - `sonar.wait` → `waiting`;
  - `case.done` with pass → `happy`;
  - failure → `sad`;
  - `needs_person` → `needsYou`;
  - `sentinel.quarantine` → `alarmed`, with the lamp set to `alert`;
  - SSE disconnect → `asleep`;
  - `resume` → `waking`.
- After a few seconds with no new events, the mood decays back to `idle`.
- The bubble is set only from narration events.

**Tests to write first:**
- each event maps to its mood and segment glow;
- after a quarantine, the lamp stays `alert` until the verdict changes;
- no bubble appears without a narration event;
- the input state is never mutated;
- a resume event carries the "Picked up at <Stage> (stage n of 7)" line.

## 2. The 3D body (M4)

Use `three` + `@react-three/fiber` only (no extra helper packages), with procedural geometry:

| Part | Geometry | Material |
|---|---|---|
| Head | sphere r≈0.55, slightly squashed | matte ink-violet (`#2B2350`-ish), roughness 0.8 |
| Visor | a flattened rounded box or a cut sphere band across the front | near-black glossy; eyes drawn on it as two emissive rounded bars |
| Headlamp | small cylinder + emissive disc on the forehead | warm white, red when `lamp === "alert"`, amber when blinking |
| Moon notch | a small crescent (two overlapping circles) at the visor corner | emissive pale yellow |
| 7 segments | spheres, radius shrinking 0.42 → 0.22 toward the tail, overlapping a little | frosted glass: `MeshStandardMaterial` with `transparent`, `opacity ≈ 0.85` and `emissive` set to the stage colour (avoid transmission materials: too slow) |

**Motion:** keep each animation short and cheap.
- Segments follow a sine wave along the spine (y offset by index × phase).
- `working`: a ripple runs from head to tail.
- `happy`: a hop with a green flash running from tail to head.
- `asleep`: the spine curls into a ring and the eyes become `– –`.

All motion is driven in `useFrame` from the current mood; never set React state per frame.

## 3. Performance (no lag, however many people watch)

- One canvas of about 200×200 px, `React.lazy`-loaded as its own chunk, so pages load without three.js.
- Device pixel ratio capped with `dpr={[1, 1.5]}`; antialiasing on; no shadows.
- `frameloop="demand"` when idle; at most 30 fps while animating (invalidate on a timer); stop on
  `document.hidden`.
- About 5k triangles in total, and no textures, model files or fonts to load or license.
- It runs only in the browser, driven by the SSE stream the page already has, so the server does no
  extra work.

## 4. 2D fallback (ships first, in M3)

An SVG Glim drawn from the same `GuideState`: a head with eyes, and seven circles coloured by
`segments`. Use it when:
- WebGL isn't available;
- `prefers-reduced-motion` is set (shown as a static pose);
- the user turns animation off (a setting stored per user).

## 5. Tour

On a first visit, Glim walks through five stops: the Dashboard queue, a case's pipeline, the Night
Theatre, the morning report, and "Needs you". Each stop:
- highlights its element;
- shows one sentence from a fixed list (product copy, not crew claims);
- has Next and Skip buttons.

Esc always closes the tour. Seen state is stored per user.

## 6. Accessibility

- Glim is a `<button aria-label="Glim, the guide: what is the crew doing?">`.
- Bubbles are mirrored in an `aria-live="polite"` region.
- Segment meaning is also given in text ("Stage 6 of 7, Verify: running").
- Status colours are always paired with an icon or a label, as everywhere in the UI.

## 7. Keep it ours

Don't add a nightcap, a plush baby face, a tail spike, a blue body, teleport smoke, eyebrows or a
paperclip shape (see §20.2 for the characters these come from). The segments-as-pipeline idea is the
signature: keep it.

## Dependencies

`three` and `@react-three/fiber` are new: check them first (npm page, maintainers, install scripts, OSV),
pin exact versions, and install with `npm ci` from the lockfile.

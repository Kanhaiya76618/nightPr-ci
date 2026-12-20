---
name: guide-character
description: How to build Glim, NightCrawler's guide - a flat blocky SVG character that stands on the run timeline node of the case's current stage, hops to the next node when a stage passes, sits with a red sign on failure, waves when a case needs you, and speaks only from the crew's narration plus fixed next-step lines. Covers glimPose and glimBubble, the SVG figure, CSS motion and reduced motion, Hide Glim, the first-visit tour and accessibility. Use when writing ui/src/guide, the run timeline, the tour, or anything that makes Glim move or speak.
---

# Glim, the guide

SPEC.md §12 says what the UI is; this file covers how to build Glim.

## The rule that matters most

Glim never makes things up. What its bubble says about a case comes from the crew: a stage's status and
its `why` (from narration). The only words the UI adds are fixed product copy for what a stage does next
("Now looking for the cause.") and for the case's state ("Screen needs you. See the Needs you link.").
Glim makes no model calls.

## 1. State: pure functions, tests first (`ui/src/guide/glim-pose.ts`)

```ts
type GlimAction = "stand" | "sign" | "wave" | "jump";
interface GlimPose { at: number; from: number; hop: boolean; action: GlimAction; motion: boolean }
function currentStageIndex(statuses: readonly string[]): number;
function glimPose(statuses: readonly string[], previousAt: number | undefined, reducedMotion: boolean): GlimPose;
function glimBubble(stages: readonly { stage: string; status: string; why: string }[]): { stage: string; text: string };
```

- The current stage is the first `failed` or `needs_person` one, else the one `running`, else the first not
  yet passed (`done`/`skipped`); Deliver when all passed.
- `hop` is true when the current node changed since the last render of the same case; never with reduced
  motion (`from === at`, `motion: false`).
- `action`: `sign` on failed, `wave` on needs you, `jump` when every stage passed, else `stand`.
- Bubble: "<Stage> passed: <its why>. <fixed next line>"; "Stopped at <Stage>: <why>"; "<Stage> needs
  you. See the Needs you link."; "All seven stages are done."

`guideState` (`guideState.ts`) still maps crew events to a mood; the page uses `asleep` (SSE lost) to
close Glim's eyes.

**Tests:** Glim sits on the current stage node and moves when the stage changes; reduced motion disables
the hop; each action; each bubble wording; no bubble words beyond narration and the fixed lines.

## 2. One figure, many poses (`ui/src/guide/Glim.tsx`)

SVG + CSS only, no image files, no 3D library, no new dependency. `GlimParts` draws Glim once from shared
parts in a 56×64 box; `GlimFigure` wraps it in its own small SVG, and the desk nests the same parts. There
is never a second drawing of Glim. Poses (`GLIM_POSES` in `glim-pose.ts`): `stand`, `hop`, `sit`, `type`,
`sip`, `wave`, `cheer`, `lean-back`, `stretch`; each is a row in `POSES` (seated or not, the two arm
angles, a body tilt, and what the right hand holds: lantern, mug, sign, report or nothing). Arms that
animate sit in `g-arm-l-group` / `g-arm-r-group`, because a CSS transform would replace the arm's own
`rotate`. Timeline actions map to poses with `figureFor` (failed = sit holding the red sign, jump = cheer).

| Part | Drawing | Colour token |
|---|---|---|
| Body | rounded square (cube front) | `--glim-body`, edge `--glim-edge` |
| Visor | one wide rounded bar across the face | `--glim-visor` |
| Eyes | two squares on the visor (flat bars when asleep) | `--accent` (lantern yellow) |
| Legs | two stubby blocks (pointing forward when seated) | `--glim-body` |
| Mug, report | held in the right hand (sip, stretch) | `--d-mug`, `--d-paper` |
| Lantern | small frame with a lit pane, in one hand | `--accent` |
| Sign | small red board with `!` (failed) | `--failed` |

All colours come from `ui/src/tokens.css`; never a hex value in a component or another stylesheet.

## 3. The night desk (`ui/src/guide/GlimDesk.tsx`)

Glim on a blocky chair at a desk: a laptop whose screen glows lantern yellow with scrolling code lines, a mug
with steam, a crescent desk lamp (the only moon left in the UI, with the one in the window), a window, and a wall clock with the real local time. One
inline SVG (`viewBox 0 0 180 120`, under 10 KB), `role="img"` with a label that follows the mood.

- **Mood** is `deskMood(crewState, now, localDate)` in `glim-pose.ts`; `crewStateOf` builds the state from
  the stream (a `case.leased` line means a worker holds the case until it ends), the cases list, `GET
  /api/crew` (`stopping`) and whether the night's report exists. Order: stopped > needs you > failed >
  working > report ready > idle. Working types and shows the stage on the screen; a real `stage.finished done`
  gives a 2 s thumbs-up; failed leans back with a red `!`; needs you stands and waves; idle sips coffee
  (every ~12 s) and watches the moon at night; a ready report turns the window to sunrise and Glim holds up
  the report (the card links to it); stopped closes the laptop and dims the lamp.
- **Motion** is `deskMotion`: `off` under reduced motion, `paused` in a hidden tab, `calm` (blink and steam
  only) after 60 s with no change, else `full`. Transform and opacity only. The scene takes no pointer
  except its bubble and the report card.
- **Where:** empty states (the desk says the sentence; the next action sits under it), the bottom-right
  ledge when no case is open (small, saying the crew status). Under 600px only the small figure shows.

## 4. Placement and motion on a case

- `GlimTrack` is its own row above the stage graph, so Glim stands right above its box and never over a
  box, text or a button. `--glim-at` / `--glim-from` / `--glim-n` place it at `(i + 0.5) / n` of the track.
- A hop is a CSS transform keyframe (~400 ms, short arc; the track is a size container, so the distance is
  in `cqw`); the element is keyed by `from-at-action`, so each change replays it once.
- `prefers-reduced-motion` (and `glim-still`) turn every animation off: it just appears at the node.
- `GlimSpeech` is its own row above the timeline: a button whose click opens that stage.
- "Hide Glim" in the top bar hides every Glim (track, desk, ledge, empty states) through `GlimContext`,
  remembered in `localStorage` (`nc-glim-hidden`).

## 5. Tour

On a first visit Glim, with its speech bubble, walks through five stops: the Cases column, the run
timeline, the Night Theatre tab, the Morning report tab, and Needs you. Each stop highlights its
element, shows one fixed sentence, and has Next and Skip. Esc always closes it; seen state is per browser.

## 6. Accessibility

- Glim is `role="img"` with `aria-label="Glim is at <Stage>"` (on the desk: the mood's label, e.g. "Glim is
  typing: working on Reproduce"); `aria-live="polite"` is on the bubble only.
- Timeline nodes are buttons labelled "<Stage>: <status label>, <duration>".
- Status colours are always paired with an icon and a text label; focus rings are lantern yellow.

## 7. Keep it ours

An original design: no nightcap, no plush face, no mouth or eyebrows, no blue or purple, nothing that
looks like another product's mascot. Charcoal cube, one visor, square yellow eyes, a lantern.

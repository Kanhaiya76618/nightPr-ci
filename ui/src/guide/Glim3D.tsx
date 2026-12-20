import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Group, Mesh, MeshStandardMaterial } from "three";
import { DISC_SEGMENTS, HEAD_DETAIL, LAMP_RADIAL, SEGMENT_DETAIL, bodyPlan, type BodyPlan, type EyeShape } from "./body.js";
import type { GuideState, Mood } from "./guideState.js";
import { MAX_DPR, frameLoopFor } from "./render-policy.js";

/**
 * Glim in 3D (docs/architecture.md §20): procedural geometry only (spheres, boxes, a cylinder and discs). This
 * module is lazy-loaded as its own chunk, so pages load without three.js. The canvas always uses
 * `frameloop="demand"`: one frame when the state changes, and while the mood moves a timer asks for frames at
 * most 30 times a second. Nothing is drawn while the tab is hidden. Motion lives in `useFrame` on refs; no React
 * state changes per frame.
 */
const SPACING = 0.42;
/** Body height per mood: a hop when happy, a droop when sad. */
const POSE_Y: Partial<Record<Mood, (t: number) => number>> = {
  happy: (t) => Math.abs(Math.sin(t * 6)) * 0.12,
  sad: () => -0.08,
};

function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(document.hidden);
  useEffect(() => {
    const on = (): void => setHidden(document.hidden);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return hidden;
}

/** Asks for frames on a timer while animating; one frame on every state change; nothing while hidden. */
function FrameDriver({ mood, hidden, plan }: { readonly mood: Mood; readonly hidden: boolean; readonly plan: BodyPlan }) {
  const invalidate = useThree((s) => s.invalidate);
  const loop = frameLoopFor(mood, hidden);
  useEffect(() => {
    if (loop.mode === "stopped") {
      return undefined;
    }
    invalidate();
    if (loop.mode !== "animating") {
      return undefined;
    }
    const timer = setInterval(() => invalidate(), 1_000 / loop.fps);
    return () => clearInterval(timer);
  }, [loop.mode, loop.fps, invalidate, plan]);
  return null;
}

/** Two eyes drawn on the visor as emissive shapes; the mood is in their shape alone. */
function Eyes({ shape }: { readonly shape: EyeShape }) {
  const colour = "#cfe8ff";
  const eye = (x: number, key: string) => {
    const tilt = shape === "chevron" ? (x < 0 ? -0.5 : 0.5) : 0;
    const arc = shape === "arc" ? 0.04 : 0;
    const size: Record<EyeShape, [number, number]> = {
      dot: [0.07, 0.11], arc: [0.12, 0.035], dash: [0.12, 0.025], ring: [0.1, 0.1], chevron: [0.12, 0.035], cursor: [0.05, 0.14], low: [0.1, 0.05],
    };
    const [w, h] = size[shape];
    const y = shape === "low" ? -0.04 : arc;
    return (
      <mesh key={key} position={[x, y, 0.33]} rotation={[0, 0, tilt]}>
        <boxGeometry args={[w, h, 0.02]} />
        <meshStandardMaterial color={colour} emissive={colour} emissiveIntensity={1.4} />
      </mesh>
    );
  };
  return shape === "cursor" ? eye(0, "c") : <>{eye(-0.14, "l")}{eye(0.14, "r")}</>;
}

/** The head: matte ink-violet, a dark glossy visor, a headlamp and a crescent-moon notch. */
function Head({ plan }: { readonly plan: BodyPlan }) {
  return (
    <group position={[0.1, 0.12, 0]}>
      <mesh scale={[1, 0.88, 0.95]}>
        <sphereGeometry args={[0.55, HEAD_DETAIL.width, HEAD_DETAIL.height]} />
        <meshStandardMaterial color="#2b2350" roughness={0.8} />
      </mesh>
      <mesh position={[0, 0, 0.32]}>
        <boxGeometry args={[0.66, 0.3, 0.2]} />
        <meshStandardMaterial color="#0e0b18" roughness={0.15} metalness={0.3} />
      </mesh>
      <group position={[0, 0.02, 0.1]}>
        <Eyes shape={plan.eyes} />
      </group>
      <group position={[0, 0.47, 0.12]} rotation={[0.5, 0, 0]}>
        <mesh>
          <cylinderGeometry args={[0.07, 0.08, 0.08, LAMP_RADIAL]} />
          <meshStandardMaterial color="#3a3060" roughness={0.6} />
        </mesh>
        <mesh position={[0, 0.045, 0]} rotation={[-Math.PI / 2, 0, 0]}>
          <circleGeometry args={[0.06, DISC_SEGMENTS]} />
          <meshStandardMaterial color={plan.lamp} emissive={plan.lamp} emissiveIntensity={2} />
        </mesh>
      </group>
      <group position={[0.27, 0.1, 0.43]}>
        <mesh>
          <circleGeometry args={[0.045, DISC_SEGMENTS]} />
          <meshStandardMaterial color="#fff2b0" emissive="#fff2b0" emissiveIntensity={1.2} />
        </mesh>
        <mesh position={[0.018, 0.012, 0.001]}>
          <circleGeometry args={[0.04, DISC_SEGMENTS]} />
          <meshStandardMaterial color="#0e0b18" />
        </mesh>
      </group>
    </group>
  );
}

/** The body: segments on a sine spine, with ripple, hop, droop and curl poses driven from the mood. */
function Body({ plan }: { readonly plan: BodyPlan }) {
  const root = useRef<Group>(null);
  const segments = useRef<(Mesh | null)[]>([]);
  const mood = useRef(plan.mood);
  mood.current = plan.mood;
  useFrame(({ clock }) => {
    const t = clock.elapsedTime;
    const m = mood.current;
    if (root.current !== null) {
      root.current.position.y = POSE_Y[m]?.(t) ?? 0;
      root.current.rotation.z = m === "thinking" ? Math.sin(t * 1.5) * 0.08 : 0;
    }
    segments.current.forEach((mesh, i) => {
      if (mesh === null) {
        return;
      }
      if (m === "asleep") {
        const a = (i / plan.segments.length) * Math.PI * 1.6 + Math.PI * 0.3;
        mesh.position.set(-Math.cos(a) * 0.55 - 0.3, -Math.sin(a) * 0.55 - 0.05, -0.1);
        return;
      }
      const amp = m === "working" ? 0.1 : m === "alarmed" ? 0.16 : 0.04;
      const speed = m === "working" ? 6 : 2;
      mesh.position.set(-(i + 1) * SPACING, Math.sin(t * speed - i * 0.8) * amp - 0.05, 0);
      const seg = plan.segments[i];
      const mat = mesh.material as MeshStandardMaterial;
      mat.emissiveIntensity = seg?.pulse === true ? 0.6 + Math.sin(t * 4) * 0.4 : 0.7;
    });
  });
  return (
    <group ref={root}>
      {plan.segments.map((s, i) => (
        <mesh key={i} ref={(m) => { segments.current[i] = m; }} position={[-(i + 1) * SPACING, -0.05, 0]}>
          <sphereGeometry args={[s.radius, SEGMENT_DETAIL.width, SEGMENT_DETAIL.height]} />
          <meshStandardMaterial color="#d8d4ea" emissive={s.emissive} emissiveIntensity={0.7} transparent opacity={s.opacity} roughness={0.35} />
        </mesh>
      ))}
      <Head plan={plan} />
    </group>
  );
}

/** 128×128 px, sized to the footer row so it never covers content; antialiasing on, no shadows, pixel ratio capped at 1.5. */
export default function Glim3D({ state, onContextLost }: { readonly state: GuideState; readonly onContextLost: () => void }) {
  const plan = useMemo(() => bodyPlan(state), [state]);
  const hidden = usePageHidden();
  return (
    <Canvas
      style={{ width: 128, height: 128 }}
      dpr={[1, MAX_DPR]}
      frameloop="demand"
      gl={{ antialias: true, alpha: true }}
      camera={{ position: [-1.2, 0.3, 3.6], fov: 45 }}
      onCreated={({ gl }) => gl.domElement.addEventListener("webglcontextlost", onContextLost)}
      aria-hidden="true"
    >
      <ambientLight intensity={0.6} />
      <directionalLight position={[2, 3, 4]} intensity={1.2} />
      <FrameDriver mood={state.mood} hidden={hidden} plan={plan} />
      <Body plan={plan} />
    </Canvas>
  );
}

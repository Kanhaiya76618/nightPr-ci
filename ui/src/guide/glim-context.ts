import { createContext } from "react";
import type { CrewState } from "./glim-pose.js";

/** The crew state the desk scene reads, and where its report card leads. */
export interface DeskSource {
  readonly state: CrewState;
  readonly reportHref: string;
  readonly reducedMotion: boolean;
}

/** Page-wide Glim settings: "Hide Glim" hides every Glim; the desk reads real crew state from here. */
export interface GlimSettings {
  readonly hidden: boolean;
  readonly desk?: DeskSource;
}

export const GlimContext = createContext<GlimSettings>({ hidden: false });

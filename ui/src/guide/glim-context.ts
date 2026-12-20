import { createContext } from "react";

/** Page-wide Glim settings, so empty states and the corner ledge honour "Hide Glim" too. */
export interface GlimSettings {
  readonly hidden: boolean;
}

export const GlimContext = createContext<GlimSettings>({ hidden: false });

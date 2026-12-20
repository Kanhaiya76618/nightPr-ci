import { useEffect, useState } from "react";

export interface Loaded<T> {
  readonly data?: T;
  readonly error?: unknown;
}

/** Load once per key change; errors are kept and shown, never swallowed. Old data stays while reloading. */
export function useLoad<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({});
  useEffect(() => {
    let live = true;
    load().then(
      (data) => live && setState({ data }),
      (error: unknown) => live && setState((s) => ({ ...s, error })),
    );
    return () => {
      live = false;
    };
  }, [key]);
  return state;
}

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

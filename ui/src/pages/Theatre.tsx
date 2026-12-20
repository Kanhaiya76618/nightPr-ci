import { api } from "../api.js";
import { href } from "../route.js";
import { Player } from "../theatre/ReplayPlayer.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { errorText, useLoad } from "../ui/useLoad.js";
import { NarrationList } from "./case-panels.js";

/** Night Theatre: the case's narrated steps with their sources, next to the Chromium player. */
export function TheatreTab({ ws, id, tick }: { readonly ws: string; readonly id: string | undefined; readonly tick: number }) {
  const { data, error } = useLoad(async () => (id === undefined ? undefined : api.case(ws, id)), `${ws}:${id ?? ""}:${tick}`);
  if (id === undefined) {
    return <EmptyState text="Pick a case on the left to watch its night." action={{ href: href.home(ws), label: "Open the newest case" }} />;
  }
  if (error !== undefined) {
    return <p className="alert" role="alert">Could not load case {id}: {errorText(error)}</p>;
  }
  if (data === undefined) {
    return <Skeleton rows={6} />;
  }
  return (
    <section className="theatre-columns" aria-label="Night Theatre">
      {data.narration.length === 0
        ? <EmptyState text="Nothing narrated for this case yet." action={{ href: href.case(ws, id), label: "Back to the case" }} />
        : <NarrationList items={data.narration} />}
      <div>
        <h3>Chromium player</h3>
        <Player narration={data.narration} frames={data.frames ?? []} />
      </div>
    </section>
  );
}

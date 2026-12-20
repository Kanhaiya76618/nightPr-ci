import { api } from "../api.js";
import { href } from "../route.js";
import { EmptyState, Skeleton } from "../ui/EmptyState.js";
import { errorText, useLoad } from "../ui/useLoad.js";
import { WitnessBrowser } from "../witness/WitnessBrowser.js";
import { NarrationList } from "./case-panels.js";

/** Night Theatre: the Witness browser (live while Verify runs, replay after), and the case's narrated steps. */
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
    <section className="theatre-tab" aria-label="Night Theatre">
      <WitnessBrowser ws={ws} caseId={id} stages={data.stages} narration={data.narration} tick={tick} />
      <h3>What the crew said</h3>
      {data.narration.length === 0
        ? <EmptyState text="Nothing narrated for this case yet." action={{ href: href.case(ws, id), label: "Back to the case" }} />
        : <NarrationList items={data.narration} />}
    </section>
  );
}

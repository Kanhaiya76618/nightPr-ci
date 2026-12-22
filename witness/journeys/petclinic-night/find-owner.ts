/**
 * Witness journey: find an owner by last name and open their page. Runs in the Playwright container against
 * http://target-app:8080 only (internal network). Short and deterministic: petclinic's seed data has owner Franklin.
 * Every step goes through `w`, so the Witness journal records it with a role + name (the selector only finds it).
 * Self-contained on purpose (no imports): the runner loads this file with Node's type stripping.
 */
interface Target {
  role: string;
  name: string;
  selector?: string;
}

interface Steps {
  goto(path: string): Promise<void>;
  fill(target: Target, value: string): Promise<void>;
  click(target: Target): Promise<void>;
  expectText(target: Target, text: string, note: string): Promise<void>;
}

export default async function findOwner(_page: unknown, ctx: { baseUrl: string; w: Steps }): Promise<void> {
  const { w } = ctx;
  await w.goto("/owners/find");
  await w.fill({ role: "textbox", name: "Last name", selector: "input[name=lastName]" }, "Franklin");
  await w.click({ role: "button", name: "Find Owner" });
  await w.expectText({ role: "heading", name: "Owner Information", selector: "h2 >> nth=0" }, "Owner Information", "the owner page opens");
  await w.expectText({ role: "cell", name: "Name", selector: 'tr:has(> th:text-is("Name")) > td' }, "George Franklin", "owner George Franklin is shown");
}

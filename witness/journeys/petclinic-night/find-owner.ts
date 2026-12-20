/**
 * Witness journey: find an owner by last name and open their page. Runs in the Playwright container against
 * http://app:8080 only (internal network). Short and deterministic: petclinic's seed data has owner Franklin.
 * Self-contained on purpose (no imports): the runner loads this file with Node's type stripping.
 */
interface Locator {
  fill(value: string): Promise<void>;
  click(): Promise<void>;
  textContent(): Promise<string | null>;
}

interface Page {
  goto(url: string): Promise<unknown>;
  locator(selector: string): Locator;
  getByRole(role: string, options: { name: string }): Locator;
}

export default async function findOwner(page: Page, ctx: { baseUrl: string }): Promise<void> {
  await page.goto(`${ctx.baseUrl}/owners/find`);
  await page.locator("input[name=lastName]").fill("Franklin");
  await page.getByRole("button", { name: "Find Owner" }).click();
  const heading = (await page.locator("h2").textContent()) ?? "";
  if (!heading.includes("Owner Information")) {
    throw new Error(`expected the owner page for Franklin, got "${heading.trim()}"`);
  }
  const name = (await page.locator("table tr td").textContent()) ?? "";
  if (!name.includes("George Franklin")) {
    throw new Error(`expected owner George Franklin, got "${name.trim()}"`);
  }
}

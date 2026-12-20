import { describe, expect, it } from "vitest";
import { mavenCoordinates, npmCoordinates, registryPublishedAt } from "../src/live/screen-input.js";

describe("live Screen input: dependency coordinates", () => {
  it("reads Maven dependencies with a literal version and leaves property versions out", () => {
    const pom = `<project><dependencies>
      <dependency><groupId>org.a</groupId><artifactId>lib</artifactId><version>1.2.3</version></dependency>
      <dependency><groupId>org.b</groupId><artifactId>other</artifactId><version>\${other.version}</version></dependency>
      <dependency><groupId>org.c</groupId><artifactId>noversion</artifactId></dependency>
    </dependencies></project>`;
    expect(mavenCoordinates(pom)).toEqual([{ ecosystem: "Maven", name: "org.a:lib", version: "1.2.3" }]);
    expect(mavenCoordinates("<dependency><groupId>x")).toEqual([]);
  });

  it("reads exact npm versions and ignores tags, URLs and bad JSON", () => {
    const pkg = JSON.stringify({ dependencies: { a: "^1.2.3", b: "latest" }, devDependencies: { c: "~0.1.0-beta.1", d: "git+https://x" } });
    expect(npmCoordinates(pkg)).toEqual([
      { ecosystem: "npm", name: "a", version: "1.2.3" },
      { ecosystem: "npm", name: "c", version: "0.1.0-beta.1" },
    ]);
    expect(npmCoordinates("{not json")).toEqual([]);
    expect(npmCoordinates("[1]")).toEqual([]);
  });

  it("accepts exactly the versions it accepted before (typescript:S8786 rewrite)", () => {
    const versionsOf = (specs: Record<string, string>) => npmCoordinates(JSON.stringify({ dependencies: specs })).map((c) => c.version);
    expect(versionsOf({ a: "1.2.3", b: "=10.20.30", c: "1.2.3+build_7", d: "1.2.3-rc.1", e: "01.2.3x" }))
      .toEqual(["1.2.3", "10.20.30", "1.2.3+build_7", "1.2.3-rc.1", "01.2.3x"]);
    expect(versionsOf({ a: "1.2", b: "1.2.x", c: "1..3", d: ".1.2.3", e: "1.2.3 || 2", f: "1.2.a", g: "1.2.3!", h: ">=1.2.3", i: "a.2.3" })).toEqual([]);
  });

  it("checks a long hostile version quickly", () => {
    const start = performance.now();
    npmCoordinates(JSON.stringify({ dependencies: { a: `1.2.${"3".repeat(50_000)}!` } }));
    expect(performance.now() - start).toBeLessThan(200);
    expect(npmCoordinates("[1]")).toEqual([]);
  });

  it("looks up publish times in npm and Maven Central, and fails closed when unknown", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://registry.npmjs.org/")) {
        return Response.json({ time: { "1.0.0": "2026-01-01T00:00:00Z" } });
      }
      if (url.includes("search.maven.org")) {
        return Response.json({ response: { docs: [{ timestamp: Date.parse("2025-05-05T00:00:00Z") }] } });
      }
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const at = registryPublishedAt(fetchImpl);
    expect((await at({ ecosystem: "npm", name: "a", version: "1.0.0" }))?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(await at({ ecosystem: "npm", name: "a", version: "9.9.9" })).toBeUndefined();
    expect((await at({ ecosystem: "Maven", name: "org.a:lib", version: "1.2.3" }))?.toISOString()).toBe("2025-05-05T00:00:00.000Z");
    const offline = registryPublishedAt((async () => { throw new Error("offline"); }) as unknown as typeof fetch);
    expect(await offline({ ecosystem: "npm", name: "a", version: "1.0.0" })).toBeUndefined();
  });
});

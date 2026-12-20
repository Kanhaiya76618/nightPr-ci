import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DOCKER_LOCATIONS, findDocker, requireDocker } from "../src/config/docker.js";
import { toolRows } from "../src/live/doctor.js";
import { testSandboxPolicy } from "../src/reproduce/reproducer.js";
import { dockerRunner } from "../src/witness/witness.js";

const only = (...present: string[]) => (p: string) => present.includes(p);

describe("resolving the docker binary (typescript:S4036: never from PATH)", () => {
  it("takes the first known location that exists, in a fixed order", () => {
    expect(DOCKER_LOCATIONS).toEqual(["/usr/local/bin/docker", "/opt/homebrew/bin/docker", "/usr/bin/docker"]);
    expect(findDocker({}, only("/usr/bin/docker", "/opt/homebrew/bin/docker"))).toEqual({ path: "/opt/homebrew/bin/docker" });
    expect(findDocker({}, only("/usr/bin/docker"))).toEqual({ path: "/usr/bin/docker" });
  });

  it("uses NC_DOCKER_PATH when set, only if it is absolute and exists", () => {
    expect(findDocker({ NC_DOCKER_PATH: "/srv/bin/docker" }, only("/srv/bin/docker", "/usr/bin/docker"))).toEqual({ path: "/srv/bin/docker" });
    expect(findDocker({ NC_DOCKER_PATH: "docker" }, only("/usr/bin/docker"))).toEqual({ error: "NC_DOCKER_PATH must be an absolute path to the docker binary" });
    expect(findDocker({ NC_DOCKER_PATH: "/nope/docker" }, only("/usr/bin/docker"))).toEqual({ error: "NC_DOCKER_PATH points to /nope/docker, which is not an executable file" });
  });

  it("fails with a plain message when docker is nowhere, and requireDocker throws it", () => {
    const missing = findDocker({}, only());
    expect(missing).toEqual({ error: "docker not found in /usr/local/bin/docker, /opt/homebrew/bin/docker, /usr/bin/docker; set NC_DOCKER_PATH" });
    expect(() => requireDocker(missing)).toThrow(/set NC_DOCKER_PATH/);
    expect(requireDocker({ path: "/usr/bin/docker" })).toBe("/usr/bin/docker");
  });
});

describe("every docker spawn uses the resolved absolute path", () => {
  it("reproducer: the test container's policy names the docker executable", () => {
    const policy = testSandboxPolicy({ image: "maven:3.9", cpus: 2, memory: "3g" }, "/w", "/usr/local/bin/docker");
    expect(policy.dockerExecutable).toBe("/usr/local/bin/docker");
  });

  it("witness: the runner executes the binary it was given, not a name looked up on PATH", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nc-docker-"));
    const fake = path.join(dir, "docker");
    writeFileSync(fake, "#!/bin/sh\necho \"fake $*\"\n");
    chmodSync(fake, 0o755);
    expect(await dockerRunner(fake)(["network", "ls"])).toEqual({ code: 0, stdout: "fake network ls\n", stderr: "" });
  });

  it("doctor: checks docker at its resolved path, and fails plainly when there is none", async () => {
    const seen: string[] = [];
    const run = async (cmd: string) => {
      seen.push(cmd);
      return true;
    };
    const ok = await toolRows(run, { path: "/opt/homebrew/bin/docker" });
    expect(seen).toContain("/opt/homebrew/bin/docker");
    expect(seen).not.toContain("docker");
    expect(ok.find((r) => r.check === "docker")?.status).toBe("ok");
    seen.length = 0;
    const missing = await toolRows(run, { error: "docker not found; set NC_DOCKER_PATH" });
    expect(missing.find((r) => r.check === "docker")).toEqual({ check: "docker", status: "fail", detail: "docker not found; set NC_DOCKER_PATH" });
    expect(seen.some((c) => c.endsWith("docker"))).toBe(false);
  });
});

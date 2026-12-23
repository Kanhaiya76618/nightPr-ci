import { describe, expect, test } from "vitest";
import { plainText } from "../src/plain-text.js";
import { settledStages } from "../src/stage-cell.js";

describe("plainText", () => {
  test("shortens a long file path to its file name and keeps the punctuation after it", () => {
    expect(plainText("Bug in src/main/java/org/x/owner/PetController.java: Strings and Boxed types")).toBe("Bug in PetController.java: Strings and Boxed types");
  });

  test("leaves URLs, branches and plain words alone", () => {
    const text = "Fix on nightcrawler/3d1c6213632c, see https://github.com/a/b/pull/5 and/or wait";
    expect(plainText(text)).toBe(text);
  });

  test("keeps a folder path that ends in a slash", () => {
    expect(plainText("under src/test/java/ only")).toBe("under src/test/java/ only");
  });

  test("says gate ids in plain words", () => {
    expect(plainText("cloud_gate failed (tests_x3 passed, sonar_check passed)")).toBe("SonarQube gate failed (tests 3× passed, SonarQube check passed)");
  });
});

describe("settledStages", () => {
  const stages = [{ stage: "reproduce", status: "done" }, { stage: "change", status: "pending" }];

  test("a finished case shows stages that never ran as skipped, not waiting", () => {
    expect(settledStages(stages, "not_reproduced").map((s) => s.status)).toEqual(["done", "skipped"]);
    expect(settledStages(stages, "done").map((s) => s.status)).toEqual(["done", "skipped"]);
  });

  test("a case that can still go on keeps its waiting stages", () => {
    for (const status of ["running", "pending", "needs_person", "cancelled"]) {
      expect(settledStages(stages, status)).toEqual(stages);
    }
  });
});

import path from "node:path";
import { MAX_MISSING_ARTIFACTS } from "../constants.js";

/**
 * Maven coordinates read from untrusted build output, by hand: lines are split on whitespace and `:`, and each
 * part is checked against one character class, so a hostile log line can't make the parser backtrack. Every
 * coordinate returned is in `mvn dependency:get -Dartifact=` form, `g:a:v[:type[:classifier]]`, and holds only
 * `[A-Za-z0-9_.-]` and `:` (safe in a shell word).
 */

/** The words Maven prints when an offline build is missing an artifact. */
const OFFLINE_MARKERS = ["in offline mode", "has not been downloaded"];
const EDGE_PUNCTUATION = new Set(["(", ")", ",", ";", ":", ".", "'", '"']);
const SAFE_PART = /^[\w.-]+$/;
const LETTER_FIRST = /^[A-Za-z]/;
const DIGIT_FIRST = /^\d/;
const SUREFIRE_ARTIFACT = "<artifactId>maven-surefire-plugin</artifactId>";

function trimPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && EDGE_PUNCTUATION.has(token.charAt(start))) {
    start++;
  }
  while (end > start && EDGE_PUNCTUATION.has(token.charAt(end - 1))) {
    end--;
  }
  return token.slice(start, end);
}

/**
 * A coordinate as Maven prints it (`g:a:v`, `g:a:type:v`, `g:a:type:classifier:v`) in dependency:get's form;
 * undefined for anything else (a URL, a time, a word).
 */
export function toGetCoordinate(token: string): string | undefined {
  const parts = token.split(":");
  if (parts.length < 3 || parts.length > 5 || !parts.every((p) => SAFE_PART.test(p))) {
    return undefined;
  }
  const [group = "", artifact = "", ...rest] = parts;
  const version = parts.at(-1) ?? "";
  if (!LETTER_FIRST.test(group) || !LETTER_FIRST.test(artifact) || !DIGIT_FIRST.test(version)) {
    return undefined;
  }
  if (parts.length === 3) {
    return token;
  }
  const type = rest[0] ?? "";
  if (!LETTER_FIRST.test(type)) {
    return undefined;
  }
  if (parts.length === 5) {
    return `${group}:${artifact}:${version}:${type}:${rest[1] ?? ""}`;
  }
  return type === "jar" ? `${group}:${artifact}:${version}` : `${group}:${artifact}:${version}:${type}`;
}

/** A coordinate in dependency:get form that is safe to pass on (re-checked before any fetch). */
export function isGetCoordinate(coordinate: string): boolean {
  const parts = coordinate.split(":");
  if (parts.length < 3 || parts.length > 5) {
    return false;
  }
  const [group = "", artifact = "", version = "", type = "jar"] = parts;
  return parts.every((p) => SAFE_PART.test(p)) && LETTER_FIRST.test(group) && LETTER_FIRST.test(artifact)
    && DIGIT_FIRST.test(version) && LETTER_FIRST.test(type);
}

/**
 * The artifacts an offline run said it could not find: coordinates on lines with Maven's offline words, never the
 * project's own (`for project g:a:v`). In order of first appearance, deduplicated, at most MAX_MISSING_ARTIFACTS.
 */
export function parseMissingArtifacts(output: string): string[] {
  const found = new Set<string>();
  for (const line of output.split("\n")) {
    if (!OFFLINE_MARKERS.some((m) => line.includes(m))) {
      continue;
    }
    const tokens = line.split(/\s+/);
    tokens.forEach((raw, i) => {
      const coordinate = tokens[i - 1] === "project" ? undefined : toGetCoordinate(trimPunctuation(raw));
      if (coordinate !== undefined && found.size < MAX_MISSING_ARTIFACTS) {
        found.add(coordinate);
      }
    });
  }
  return [...found];
}

/** The maven-surefire-plugin versions in an effective pom (the `<version>` right after its artifactId). */
export function parseSurefireVersions(effectivePom: string): string[] {
  const versions = new Set<string>();
  let at = effectivePom.indexOf(SUREFIRE_ARTIFACT);
  while (at >= 0) {
    const from = at + SUREFIRE_ARTIFACT.length;
    const next = effectivePom.slice(from, from + 200).trimStart();
    const close = next.indexOf("</version>");
    const version = next.startsWith("<version>") && close > 0 ? next.slice("<version>".length, close).trim() : "";
    if (SAFE_PART.test(version) && DIGIT_FIRST.test(version)) {
      versions.add(version);
    }
    at = effectivePom.indexOf(SUREFIRE_ARTIFACT, from);
  }
  return [...versions];
}

/** Where an artifact's file sits in a Maven local repository (`g/r/o/u/p/artifact/version/artifact-version[-classifier].ext`). */
export function artifactFile(repository: string, coordinate: string): string {
  const [group = "", artifact = "", version = "", type = "jar", classifier] = coordinate.split(":");
  const ext = type === "pom" ? "pom" : "jar";
  const name = `${artifact}-${version}${classifier === undefined ? "" : `-${classifier}`}.${ext}`;
  return path.join(repository, ...group.split("."), artifact, version, name);
}

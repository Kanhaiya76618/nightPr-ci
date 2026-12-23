/** Gate ids from the Verifier, in the words the page uses. */
const GATE_WORDS: readonly (readonly [string, string])[] = [
  ["cloud_gate", "SonarQube gate"], ["sonar_check", "SonarQube check"], ["sonar_issue", "SonarQube issue check"], ["tests_x3", "tests 3×"],
];

/** Fewer folders than this and a path is short enough to read as it is (a branch such as `nightcrawler/ab12`). */
const LONG_PATH_FOLDERS = 2;

function shortPath(word: string): string {
  const parts = word.split("/");
  const file = parts.at(-1) ?? "";
  return parts.length <= LONG_PATH_FOLDERS || file === "" || word.includes("://") ? word : file;
}

/**
 * A title or reason made easy to scan: long file paths become file names and gate ids become words. For display only:
 * the full text goes in the element's tooltip, and logs always show the original.
 */
export function plainText(text: string): string {
  const short = text.split(" ").map(shortPath).join(" ");
  return GATE_WORDS.reduce((t, [id, words]) => t.replaceAll(id, words), short);
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { SONAR_MCP_TIMEOUT_MS } from "../constants.js";
import type { SonarIssueRef } from "./sonar-issue.js";

/** One issue from the SonarQube MCP Server's local analysis. */
export interface SonarIssue {
  readonly rule: string;
  readonly message: string;
  readonly severity: string;
}

/** Gate 4 result. `skipped` is never counted as passed (sonarqube-gate skill). */
export interface SonarCheckResult {
  readonly status: "passed" | "failed" | "skipped";
  readonly newIssues: readonly (SonarIssue & { readonly file: string })[];
  readonly reason: string;
  /** For a `sonar_issue` case: is the issue it was opened for gone? `skipped` means nothing could prove it. */
  readonly issue?: { readonly status: "passed" | "failed" | "skipped"; readonly reason: string };
}

/** Severities that fail the gate: major or worse (old and new Sonar scales). */
const BLOCKING = new Set(["MAJOR", "CRITICAL", "BLOCKER", "HIGH", "MEDIUM"]);

/** Issues on the fix that weren't on the base, matched by rule and message (never by line). */
export function newIssues(base: readonly SonarIssue[], fix: readonly SonarIssue[]): SonarIssue[] {
  const counts = new Map<string, number>();
  for (const i of base) {
    const key = `${i.rule}\u0000${i.message}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return fix.filter((i) => {
    const key = `${i.rule}\u0000${i.message}`;
    const left = counts.get(key) ?? 0;
    counts.set(key, left - 1);
    return left <= 0;
  });
}

export interface FileVersions {
  readonly path: string;
  /** Content before the fix; undefined for a new file. */
  readonly base: string | undefined;
  readonly fix: string;
}

export type AnalyzeFn = (file: string, content: string) => Promise<readonly SonarIssue[]>;

interface Analysis {
  readonly before: readonly SonarIssue[];
  readonly after: readonly SonarIssue[];
}

/** What silences a rule in the code instead of fixing it. */
const SILENCERS = ["NOSONAR", "@SuppressWarnings"];
const silencersIn = (text: string): number => SILENCERS.reduce((n, word) => n + text.split(word).length - 1, 0);

/** Is the case's issue gone from its file? Compared by rule and message, before and after the fix. */
function issueGone(issue: SonarIssueRef, files: readonly FileVersions[], analyses: ReadonlyMap<string, Analysis>): NonNullable<SonarCheckResult["issue"]> {
  const analysis = analyses.get(issue.file);
  if (analysis === undefined) {
    return { status: "failed", reason: `the fix does not change ${issue.file}, where the issue is` };
  }
  if (files.some((f) => silencersIn(f.fix) > silencersIn(f.base ?? ""))) {
    return { status: "failed", reason: `the fix silences ${issue.rule} (${SILENCERS.join(", ")}) instead of fixing the code` };
  }
  const count = (issues: readonly SonarIssue[]): number => issues.filter((i) => i.rule === issue.rule && i.message.trim() === issue.message.trim()).length;
  const before = count(analysis.before);
  if (before === 0) {
    return { status: "skipped", reason: `the local analyzer does not report ${issue.rule} in ${issue.file} before the fix, so it can't prove the issue is gone` };
  }
  return count(analysis.after) < before
    ? { status: "passed", reason: `${issue.rule} is gone from ${issue.file}` }
    : { status: "failed", reason: `${issue.rule} is still in ${issue.file}: ${issue.message}` };
}

/**
 * Run the check over every changed file; a blocking new issue fails it, an analyzer error skips it. For a case opened
 * from a SonarQube issue, any new issue fails it, whatever its severity, and `issue` says whether that issue is gone.
 */
export async function runSonarCheck(files: readonly FileVersions[], analyze: AnalyzeFn, issue?: SonarIssueRef): Promise<SonarCheckResult> {
  const found: (SonarIssue & { file: string })[] = [];
  const analyses = new Map<string, Analysis>();
  try {
    for (const f of files) {
      const before = f.base === undefined ? [] : await analyze(f.path, f.base);
      const after = await analyze(f.path, f.fix);
      analyses.set(f.path, { before, after });
      found.push(...newIssues(before, after).map((i) => ({ ...i, file: f.path })));
    }
  } catch (error) {
    return { status: "skipped", newIssues: [], reason: `Sonar check unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
  const proof = issue === undefined ? {} : { issue: issueGone(issue, files, analyses) };
  const blocking = found.filter((i) => issue !== undefined || BLOCKING.has(i.severity.toUpperCase()));
  if (blocking.length > 0) {
    return { status: "failed", newIssues: found, reason: blocking.map((i) => `${i.rule} in ${i.file}: ${i.message}`).join("; "), ...proof };
  }
  return { status: "passed", newIssues: found, reason: found.length === 0 ? "no new issues" : `${found.length} minor new issue(s)`, ...proof };
}

const AnalysisSchema = z.object({
  issues: z.array(z.object({
    ruleKey: z.string().optional(), rule: z.string().optional(),
    // `primaryMessage` in the current server, `message` in older ones.
    primaryMessage: z.string().optional(), message: z.string().optional(),
    severity: z.string().default("MINOR"),
  })).default([]),
});

/** Parse the text the MCP tool returns: JSON with an `issues` list. */
export function parseAnalysis(text: string): SonarIssue[] {
  return AnalysisSchema.parse(JSON.parse(text)).issues.map((i) => ({ rule: i.ruleKey ?? i.rule ?? "unknown", message: i.primaryMessage ?? i.message ?? "no message", severity: i.severity }));
}

const MCP_ERROR_MAX_CHARS = 300;

/** File extension -> the `language` analyze_code_snippet takes (sonarqube-mcp 2026-12 schema); undefined = not analysed. */
const SONAR_LANGUAGES: Readonly<Record<string, string>> = {
  java: "java", kt: "kotlin", kts: "kts", ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", py: "python", go: "go",
  rb: "ruby", php: "php", xml: "xml", html: "html", css: "css", scss: "scss", tf: "terraform", vue: "vue",
};

export function sonarLanguageOf(file: string): string | undefined {
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  return file.includes(".") ? SONAR_LANGUAGES[ext] : undefined;
}

/** The server answers "initialization is taking longer" while it loads its analyzers: wait and ask again. */
const WARMUP_RETRIES = 6;
const WARMUP_WAIT_MS = 10_000;

async function callAnalyzer(client: Client, args: Record<string, string>): Promise<{ isError: boolean; text: string }> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await client.callTool({ name: "analyze_code_snippet", arguments: args }, undefined, { timeout: SONAR_MCP_TIMEOUT_MS });
    const parts = z.array(z.object({ type: z.string(), text: z.string().optional() })).parse(result.content);
    const text = parts.find((p) => p.type === "text")?.text ?? "{}";
    const warming = result.isError === true && text.includes("initialization is taking longer");
    if (!warming || attempt >= WARMUP_RETRIES) {
      return { isError: result.isError === true, text };
    }
    await new Promise((resolve) => setTimeout(resolve, WARMUP_WAIT_MS));
  }
}

export interface McpServerConfig {
  readonly command: string;
  readonly args: readonly string[];
  /** Only the read-only SONARQUBE_TOKEN and SONARQUBE_ORG; nothing else is passed. */
  readonly env: Readonly<Record<string, string>>;
}

/** The SonarQube MCP Server (`sonarsource/sonarqube-mcp`, stdio) as an analyzer: only `analyze_code_snippet`. */
export async function withSonarMcp<T>(server: McpServerConfig, use: (analyze: AnalyzeFn) => Promise<T>): Promise<T> {
  const client = new Client({ name: "nightcrawler-verifier", version: "0.1.0" });
  const transport = new StdioClientTransport({ command: server.command, args: [...server.args], env: { ...server.env } });
  await client.connect(transport, { timeout: SONAR_MCP_TIMEOUT_MS });
  try {
    return await use(async (file, content) => {
      const language = sonarLanguageOf(file);
      if (language === undefined) {
        return [];
      }
      const scope = /(^|\/)(src\/)?test(s)?\//.test(file) ? "TEST" : "MAIN";
      const { isError, text } = await callAnalyzer(client, { fileContent: content, language, scope });
      const result = { isError };
      if (result.isError === true) {
        throw new Error(`analyze_code_snippet refused ${file}: ${text.slice(0, MCP_ERROR_MAX_CHARS)}`);
      }
      return parseAnalysis(text);
    });
  } finally {
    await client.close();
  }
}

// Case studies: up to MAX_CASES merged PRs that the person selects. Each one
// joins three sources, and the page labels each source:
// - facts from GitHub (size, layers, merge date): verified;
// - effort from the Claude Code transcripts (the CLI computes it): self-reported;
// - the story (problem, the difficult part, result): self-described.
// For a PR in a private repository, the page never shows its title,
// repository or link.

import { esc, fmtN } from "./card";
import { BadRow, PR_URL } from "./rows";

export const MAX_CASES = 5;
const TEXT_MIN = 20;
const TEXT_MAX = 700;

export interface Effort {
  minutes?: number; // active minutes (5-minute slots) in the sessions that made the PR
  prompts?: number;
  tool_calls?: number;
  tests?: number; // test runs
  sessions?: number;
}

export interface CaseInput {
  url: string;
  problem: string;
  hard_part: string;
  result: string;
  effort: Effort | null;
}

// What the profile (and so the public page and JSON) holds for a case.
export interface CaseStudy {
  public: boolean;
  title: string | null; // public repositories only
  url: string | null; // public repositories only
  repo: string | null; // public repositories only
  merged_at: string | null;
  lines: number | null;
  files: number | null;
  layers: string[];
  problem: string;
  hard_part: string;
  result: string;
  effort: Effort | null;
}

const EFFORT_MAX: Record<keyof Effort, number> = {
  minutes: 60 * 24 * 60,
  prompts: 100_000,
  tool_calls: 1_000_000,
  tests: 100_000,
  sessions: 10_000,
};

function text(v: unknown, what: string): string {
  if (typeof v !== "string") throw new BadRow(`${what} must be text`);
  // Plain text only: no control characters, at most two line breaks in a row.
  const t = v
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (t.length < TEXT_MIN) throw new BadRow(`${what} is too short (${TEXT_MIN} characters or more)`);
  if (t.length > TEXT_MAX) throw new BadRow(`${what} is too long (${TEXT_MAX} characters or less)`);
  return t;
}

export function checkCases(body: unknown): CaseInput[] {
  const list = (body as { cases?: unknown })?.cases;
  if (!Array.isArray(list)) throw new BadRow("cases must be a list");
  if (list.length > MAX_CASES) throw new BadRow(`${MAX_CASES} case studies or less`);
  const seen = new Set<string>();
  return list.map((c: any, i) => {
    const where = `case ${i}`;
    const url = String(c?.url ?? "");
    if (!PR_URL.test(url)) throw new BadRow(`${where}: the PR URL is not valid`);
    if (seen.has(url.toLowerCase())) throw new BadRow(`${where}: the PR is in the list two times`);
    seen.add(url.toLowerCase());
    let effort: Effort | null = null;
    if (c?.effort !== undefined && c?.effort !== null) {
      if (typeof c.effort !== "object") throw new BadRow(`${where}: effort must be an object`);
      effort = {};
      for (const k of Object.keys(EFFORT_MAX) as (keyof Effort)[]) {
        const v = c.effort[k];
        if (v === undefined || v === null) continue;
        if (!Number.isInteger(v) || v < 0 || v > EFFORT_MAX[k]) throw new BadRow(`${where}: effort.${k} is not valid`);
        effort[k] = v;
      }
    }
    return {
      url,
      problem: text(c?.problem, `${where}: problem`),
      hard_part: text(c?.hard_part, `${where}: hard_part`),
      result: text(c?.result, `${where}: result`),
      effort,
    };
  });
}

const LAYER_NAMES: Record<string, string> = {
  backend: "backend code",
  api: "API",
  ui: "UI",
  tests: "tests",
  infrastructure: "infrastructure and CI",
  database: "database and migrations",
  auth: "auth and security",
  mobile: "mobile",
  docs: "docs",
  config: "config",
};

function para(t: string): string {
  return t
    .split("\n\n")
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

function effortLine(e: Effort): string {
  const parts: string[] = [];
  if (e.minutes) parts.push(e.minutes >= 90 ? `${Math.round(e.minutes / 6) / 10} active hours` : `${e.minutes} active minutes`);
  if (e.sessions) parts.push(`${fmtN(e.sessions)} session${e.sessions === 1 ? "" : "s"}`);
  if (e.prompts) parts.push(`${fmtN(e.prompts)} prompts`);
  if (e.tool_calls) parts.push(`${fmtN(e.tool_calls)} tool calls`);
  if (e.tests) parts.push(`${fmtN(e.tests)} test runs`);
  return parts.join(" · ");
}

export function caseSection(cases: CaseStudy[] | undefined): string {
  if (!cases?.length) return "";
  const v = `<span class="label v">verified on GitHub</span>`;
  const s = `<span class="label">self-reported</span>`;
  const d = `<span class="label">self-described</span>`;
  const items = cases.map((c, i) => {
    const title = c.public && c.title ? esc(c.title) : `Case ${i + 1}: a PR in a private repository`;
    const where = c.public && c.url && c.repo ? `<a href="${esc(c.url)}">${esc(c.repo)}</a> · ` : "";
    const facts: string[] = [];
    if (c.merged_at) facts.push(`merged ${esc(c.merged_at.slice(0, 10))}`);
    if (c.lines !== null) facts.push(`${fmtN(c.lines)} lines in ${fmtN(c.files ?? 0)} files`);
    if (c.layers.length) facts.push(c.layers.map((l) => esc(LAYER_NAMES[l] ?? l)).join(", "));
    const effort = c.effort ? effortLine(c.effort) : "";
    return `<div class="case"><h3>${title}</h3>
<p class="facts">${where}${facts.join(" · ")} ${v}</p>
${effort ? `<p class="facts">With Claude Code: ${effort} ${s}</p>` : ""}
<dl><dt>The problem ${d}</dt><dd>${para(c.problem)}</dd>
<dt>The difficult part</dt><dd>${para(c.hard_part)}</dd>
<dt>The result</dt><dd>${para(c.result)}</dd></dl></div>`;
  });
  return `<h2>Case studies</h2>
<p class="lead">PRs that this person selected to show the work in detail. GitHub confirms the facts; the person wrote the text.</p>
${items.join("\n")}`;
}

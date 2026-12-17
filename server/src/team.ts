// Teams: a weekly summary of the PRs of one GitHub organization that installed
// the tokstats.dev GitHub App. An admin of the organization sets it up
// (`tokstats team setup ORG`); the Worker posts it to a Slack channel every
// Monday, and a secret link shows it on an office screen. It shows the flow
// week over week: opened and merged PRs, the wait for the first review, the
// time to merge, merged PRs for each person (with the size of their PRs), the
// most active repos, the PRs that wait for a review, and the review coverage
// (an AI review or a human review before the merge).

import { prSize } from "./layers";

export interface TeamSettings {
  ai_marker: string; // regular expression (case-insensitive) for the first line of an AI review comment
  ai_bots: string[]; // bot logins whose review or comment is an AI review
  ai_ignore: string; // regular expression: a bot comment that matches it is not a review (for example a setup error)
  risky: string[]; // layers that need a human review
  post_hour: number; // the hour (UTC) on Monday for the Slack post
  deploy_workflow: string; // regular expression (case-insensitive) for the name or file of a deploy workflow
}

export const DEFAULT_SETTINGS: TeamSettings = {
  ai_marker: "^\\W*(independent\\s+)?AI review",
  ai_bots: ["claude", "coderabbitai", "copilot-pull-request-reviewer", "github-copilot"],
  ai_ignore: "More than one Claude organization|none has been chosen|not (yet )?(set up|connected|enabled)",
  risky: ["database", "auth", "infrastructure"],
  post_hour: 8,
  deploy_workflow: "deploy",
};

const RISKY_LAYERS = new Set(["database", "auth", "infrastructure", "api", "ui", "mobile", "backend"]);
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(\[bot\])?$/;

export class BadSettings extends Error {}

// Stored settings from an older version can miss a field: the default fills it.
export function storedSettings(json: string): TeamSettings {
  return { ...DEFAULT_SETTINGS, ...(JSON.parse(json) as Partial<TeamSettings>) };
}

export function checkSettings(input: unknown, base: TeamSettings = DEFAULT_SETTINGS): TeamSettings {
  const s = { ...DEFAULT_SETTINGS, ...base, ...((input as object) ?? {}) } as TeamSettings;
  if (typeof s.ai_marker !== "string" || !s.ai_marker || s.ai_marker.length > 200) throw new BadSettings("ai_marker must be a short text");
  try {
    new RegExp(s.ai_marker, "i");
  } catch {
    throw new BadSettings("ai_marker is not a valid regular expression");
  }
  if (typeof s.ai_ignore !== "string" || s.ai_ignore.length > 300) throw new BadSettings("ai_ignore must be a short text");
  try {
    new RegExp(s.ai_ignore || "(?!)", "i");
  } catch {
    throw new BadSettings("ai_ignore is not a valid regular expression");
  }
  if (typeof s.deploy_workflow !== "string" || !s.deploy_workflow || s.deploy_workflow.length > 200) {
    throw new BadSettings("deploy_workflow must be a short text");
  }
  try {
    new RegExp(s.deploy_workflow, "i");
  } catch {
    throw new BadSettings("deploy_workflow is not a valid regular expression");
  }
  if (!Array.isArray(s.ai_bots) || s.ai_bots.length > 20 || !s.ai_bots.every((b) => typeof b === "string" && LOGIN.test(b))) {
    throw new BadSettings("ai_bots must be a list of GitHub logins (20 or less)");
  }
  if (!Array.isArray(s.risky) || !s.risky.every((l) => RISKY_LAYERS.has(l))) {
    throw new BadSettings(`risky must be a list of layers: ${[...RISKY_LAYERS].join(", ")}`);
  }
  if (!Number.isInteger(s.post_hour) || s.post_hour < 0 || s.post_hour > 23) throw new BadSettings("post_hour must be 0 to 23 (UTC)");
  return {
    ai_marker: s.ai_marker,
    ai_bots: s.ai_bots.map((b) => b.replace(/\[bot\]$/, "")),
    ai_ignore: s.ai_ignore,
    risky: [...new Set(s.risky)],
    post_hour: s.post_hour,
    deploy_workflow: s.deploy_workflow,
  };
}

// ---------------------------------------------------------------- weeks

const DAY = 24 * 3600_000;

// The Monday (UTC) of the week of `t`, as YYYY-MM-DD.
export function weekOf(t: number): string {
  const d = new Date(t);
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY;
  return new Date(monday).toISOString().slice(0, 10);
}

export function addWeeks(week: string, n: number): string {
  return new Date(Date.parse(week + "T00:00:00Z") + n * 7 * DAY).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------- PRs from GitHub

interface Actor {
  login: string;
  __typename?: string;
}

export interface GhPr {
  number: number;
  url: string;
  repository: { nameWithOwner: string };
  author: Actor | null;
  createdAt: string;
  mergedAt: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  files?: { nodes: { path: string; additions: number; deletions: number }[] } | null;
  reviews?: { nodes: { author: Actor | null; state: string; submittedAt: string | null; body: string | null; comments?: { totalCount: number } }[] } | null;
  comments?: { nodes: { author: Actor | null; createdAt: string; body: string | null }[] } | null;
  reviewRequests?: { nodes: { requestedReviewer: { login?: string; name?: string } | null }[] } | null;
}

const PR_FIELDS = `number url repository { nameWithOwner } author { login __typename } createdAt mergedAt additions deletions changedFiles
  reviews(first: 50) { nodes { author { login __typename } state submittedAt body comments { totalCount } } }
  comments(first: 50) { nodes { author { login __typename } createdAt body } }`;

// 25 PRs for each page: with 50, GitHub sometimes answers 504 (time-out) for a
// large organization, because each PR brings its files, reviews and comments.
export const MERGED_QUERY = `query($q: String!, $after: String) { search(type: ISSUE, query: $q, first: 25, after: $after) {
  issueCount pageInfo { hasNextPage endCursor }
  nodes { ... on PullRequest { ${PR_FIELDS} files(first: 100) { nodes { path additions deletions } } } } } }`;

export const OPEN_QUERY = `query($q: String!, $after: String) { search(type: ISSUE, query: $q, first: 50, after: $after) {
  issueCount pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${PR_FIELDS} reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { name } ... on Bot { login } } } } } } } }`;

type Gql = (query: string, variables: Record<string, unknown>) => Promise<any>;

async function search(gql: Gql, q: string): Promise<{ count: number; prs: GhPr[] }> {
  const prs: GhPr[] = [];
  let after: string | null = null;
  let count = 0;
  for (let page = 0; page < 40; page++) {
    const d = await gql(MERGED_QUERY, { q, after });
    count = d.search.issueCount;
    prs.push(...(d.search.nodes as GhPr[]).filter((p) => p && p.number));
    if (!d.search.pageInfo.hasNextPage) break;
    after = d.search.pageInfo.endCursor;
  }
  return { count, prs };
}

// The PRs that merged in the week. GitHub search gives at most 1,000 results
// for one query: for a larger week, ask for each day.
export async function mergedPrs(gql: Gql, org: string, week: string): Promise<GhPr[]> {
  const end = addWeeks(week, 1);
  const last = new Date(Date.parse(end + "T00:00:00Z") - DAY).toISOString().slice(0, 10);
  const r = await search(gql, `org:${org} is:pr is:merged merged:${week}..${last}`);
  if (r.count <= 1000) return r.prs;
  const out: GhPr[] = [];
  for (let i = 0; i < 7; i++) {
    const day = new Date(Date.parse(week + "T00:00:00Z") + i * DAY).toISOString().slice(0, 10);
    out.push(...(await search(gql, `org:${org} is:pr is:merged merged:${day}`)).prs);
  }
  return out;
}

export const COUNT_QUERY = `query($q: String!) { search(type: ISSUE, query: $q, first: 1) { issueCount } }`;

// The open PRs (not drafts) of the last STALE_DAYS days, oldest first (at most
// 200), and the number of older open PRs.
export async function openPrs(gql: Gql, org: string, now = Date.now()): Promise<{ prs: GhPr[]; stale: number }> {
  const since = new Date(now - STALE_DAYS * DAY).toISOString().slice(0, 10);
  const prs: GhPr[] = [];
  let after: string | null = null;
  for (let page = 0; page < 4; page++) {
    const d = await gql(OPEN_QUERY, { q: `org:${org} is:pr is:open draft:false created:>=${since} sort:created-asc`, after });
    prs.push(...(d.search.nodes as GhPr[]).filter((p) => p && p.number));
    if (!d.search.pageInfo?.hasNextPage) break;
    after = d.search.pageInfo.endCursor;
  }
  const c = await gql(COUNT_QUERY, { q: `org:${org} is:pr is:open draft:false created:<${since}` });
  return { prs, stale: c.search.issueCount ?? 0 };
}

// The summary of one week: the merged PRs, and the count of opened PRs.
export async function computeWeek(gql: Gql, org: string, week: string, s: TeamSettings): Promise<TeamWeek> {
  const w = summarizeWeek(week, await mergedPrs(gql, org, week), s);
  const last = new Date(Date.parse(addWeeks(week, 1) + "T00:00:00Z") - DAY).toISOString().slice(0, 10);
  const c = await gql(COUNT_QUERY, { q: `org:${org} is:pr created:${week}..${last}` });
  w.opened = c.search.issueCount ?? null;
  return w;
}

// ---------------------------------------------------------------- one PR

const isBot = (a: Actor | null | undefined) => !a || a.__typename === "Bot" || /\[bot\]$/.test(a.login);
const lc = (s: string | undefined | null) => (s ?? "").toLowerCase();

function firstLine(body: string | null): string {
  return (body ?? "").trim().split("\n")[0] ?? "";
}

export interface PrCheck {
  ai: boolean; // an AI review before the merge
  human: boolean; // a review by another person before the merge
  found: string[]; // other people whose review found something
  first: number | null; // the time of the first review (AI or human), ms
  approved: boolean; // approved by another person (not a bot, not an AI review) before the merge
  approvers: [string, boolean][]; // people who approved before the merge: login, AI-assisted (the approval text is an AI review)
  bot_approved: boolean; // approved by a bot before the merge
  first_approval: number | null; // the time of the first approval (person or bot), ms
}

// The checks of a PR before `until` (the merge, or now for an open PR).
export function prCheck(pr: GhPr, s: TeamSettings, until: number): PrCheck {
  const author = lc(pr.author?.login);
  const marker = new RegExp(s.ai_marker, "i");
  const ignore = s.ai_ignore ? new RegExp(s.ai_ignore, "i") : null;
  const bots = new Set(s.ai_bots.map(lc));
  const before = (t: string | null) => !t || Date.parse(t) <= until;
  const isAi = (who: string, body: string | null) =>
    (bots.has(who) || marker.test(firstLine(body))) && !(ignore && ignore.test((body ?? "").slice(0, 1000)));
  let ai = false;
  let human = false;
  let first: number | null = null;
  const seen = (t: string | null) => {
    const x = t ? Date.parse(t) : NaN;
    if (Number.isFinite(x) && (first === null || x < first)) first = x;
  };
  const found = new Set<string>();
  const approvers = new Map<string, boolean>();
  let botApproved = false;
  let firstApproval: number | null = null;
  for (const r of pr.reviews?.nodes ?? []) {
    if (r.state === "PENDING" || !before(r.submittedAt)) continue;
    const who = lc(r.author?.login);
    if (r.state === "APPROVED" && who && who !== author) {
      const t = r.submittedAt ? Date.parse(r.submittedAt) : NaN;
      if (Number.isFinite(t) && (firstApproval === null || t < firstApproval)) firstApproval = t;
      if (isBot(r.author) || bots.has(who)) botApproved = true;
      else approvers.set(r.author!.login, (approvers.get(r.author!.login) ?? false) || isAi(who, r.body));
    }
    if (isAi(who, r.body)) {
      ai = true;
      seen(r.submittedAt);
      continue;
    }
    if (isBot(r.author) || !who || who === author) continue;
    human = true;
    seen(r.submittedAt);
    if (r.state === "CHANGES_REQUESTED" || (r.comments?.totalCount ?? 0) > 0) found.add(r.author!.login);
  }
  for (const c of pr.comments?.nodes ?? []) {
    if (!before(c.createdAt)) continue;
    if (isAi(lc(c.author?.login), c.body)) {
      ai = true;
      seen(c.createdAt);
    }
  }
  const approved = [...approvers.values()].some((viaAi) => !viaAi);
  return { ai, human, found: [...found], first, approved, approvers: [...approvers], bot_approved: botApproved, first_approval: firstApproval };
}

// The review status of a merged PR: an AI review and an approval by another
// person ("both", the target), only one of them, or neither ("none").
export type ReviewStatus = "both" | "ai" | "human" | "none";
export const STATUSES: ReviewStatus[] = ["both", "ai", "human", "none"];

export function reviewStatus(c: PrCheck): ReviewStatus {
  return c.ai && c.approved ? "both" : c.ai ? "ai" : c.approved ? "human" : "none";
}

// An approval soon after the PR opened, for a large PR: a sign of an approval
// without a real review.
export const QUICK_APPROVAL_MS = 5 * 60_000;
export const LARGE_PR_LINES = 500;

// ---------------------------------------------------------------- the week

export interface TeamWeek {
  week: string; // Monday, YYYY-MM-DD (UTC)
  merged: number; // merged PRs by people (bots left out)
  opened?: number | null; // PRs opened in the week (all authors, also bots)
  bot_prs: number;
  repos: number;
  people: number;
  checked: number; // reviewed before the merge: an AI review or a human review
  ai: number;
  human: number;
  risky: number;
  risky_human: number;
  fast_unchecked: number; // merged in less than 10 minutes, with no check
  hours_median: number | null; // open to merge
  hours_p90: number | null;
  wait_median?: number | null; // hours from open to the first review (reviewed PRs only)
  wait_p90?: number | null;
  lines_median: number | null;
  by_repo: [string, number, number][]; // repo, merged, checked
  // login: merged, checked, lines (added + removed), added, removed (lines without generated files)
  by_author: Record<string, [number, number, number?, number?, number?]>;
  found: Record<string, number>; // reviewer: PRs where the review found something
  // Review status (see reviewStatus): counts in the order of STATUSES. Absent in
  // weeks from an older version; the hourly update computes them again.
  status?: [number, number, number, number];
  by_status?: Record<string, [number, number, number, number]>; // author: the same counts
  approvals?: Record<string, [number, number]>; // reviewer: PRs approved manually, PRs approved with an AI review
  bot_approvals?: number; // PRs approved by a bot
  quick_large?: number; // large PRs (LARGE_PR_LINES) approved in less than 5 minutes after they opened
}

function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

const round1 = (x: number | null) => (x === null ? null : Math.round(x * 10) / 10);

export function summarizeWeek(week: string, prs: GhPr[], s: TeamSettings): TeamWeek {
  const risky = new Set(s.risky);
  const seen = new Set<string>();
  const repo = new Map<string, [number, number]>();
  const byAuthor: Record<string, [number, number, number?, number?, number?]> = {};
  const found: Record<string, number> = {};
  const byStatus: Record<string, [number, number, number, number]> = {};
  const approvals: Record<string, [number, number]> = {};
  const hours: number[] = [];
  const waits: number[] = [];
  const lines: number[] = [];
  const w: TeamWeek = {
    week, merged: 0, opened: null, bot_prs: 0, repos: 0, people: 0, checked: 0, ai: 0, human: 0, risky: 0, risky_human: 0,
    fast_unchecked: 0, hours_median: null, hours_p90: null, wait_median: null, wait_p90: null, lines_median: null, by_repo: [], by_author: byAuthor, found,
    status: [0, 0, 0, 0], by_status: byStatus, approvals, bot_approvals: 0, quick_large: 0,
  };
  for (const pr of prs) {
    if (!pr.mergedAt || seen.has(pr.url)) continue;
    seen.add(pr.url);
    if (isBot(pr.author)) {
      w.bot_prs += 1;
      continue;
    }
    const merged = Date.parse(pr.mergedAt);
    const c = prCheck(pr, s, merged);
    const ok = c.ai || c.human;
    const size = prSize(pr, pr.files?.nodes ?? []);
    const h = (merged - Date.parse(pr.createdAt)) / 3600_000;
    w.merged += 1;
    if (ok) w.checked += 1;
    if (c.ai) w.ai += 1;
    if (c.human) w.human += 1;
    if (size.layers.some((l) => risky.has(l))) {
      w.risky += 1;
      if (c.human) w.risky_human += 1;
    }
    if (!ok && h < 10 / 60) w.fast_unchecked += 1;
    hours.push(h);
    lines.push(size.additions + size.deletions);
    const r = repo.get(pr.repository.nameWithOwner) ?? [0, 0];
    repo.set(pr.repository.nameWithOwner, [r[0] + 1, r[1] + (ok ? 1 : 0)]);
    const a = (byAuthor[pr.author!.login] ??= [0, 0, 0, 0, 0]);
    a[0] += 1;
    if (ok) a[1] += 1;
    a[2] = (a[2] ?? 0) + size.additions + size.deletions;
    a[3] = (a[3] ?? 0) + size.additions;
    a[4] = (a[4] ?? 0) + size.deletions;
    if (c.first !== null) waits.push(Math.max(0, (c.first - Date.parse(pr.createdAt)) / 3600_000));
    for (const f of c.found) found[f] = (found[f] ?? 0) + 1;
    const st = STATUSES.indexOf(reviewStatus(c));
    w.status![st] += 1;
    (byStatus[pr.author!.login] ??= [0, 0, 0, 0])[st] += 1;
    for (const [login, viaAi] of c.approvers) (approvals[login] ??= [0, 0])[viaAi ? 1 : 0] += 1;
    if (c.bot_approved) w.bot_approvals! += 1;
    if (c.first_approval !== null && size.additions + size.deletions > LARGE_PR_LINES && c.first_approval - Date.parse(pr.createdAt) < QUICK_APPROVAL_MS) {
      w.quick_large! += 1;
    }
  }
  w.repos = repo.size;
  w.people = Object.keys(byAuthor).length;
  w.by_repo = [...repo].map(([k, v]) => [k, v[0], v[1]] as [string, number, number]).sort((a, b) => b[1] - a[1]);
  w.hours_median = round1(quantile(hours, 0.5));
  w.hours_p90 = round1(quantile(hours, 0.9));
  w.wait_median = round1(quantile(waits, 0.5));
  w.wait_p90 = round1(quantile(waits, 0.9));
  w.lines_median = quantile(lines, 0.5);
  return w;
}

// ---------------------------------------------------------------- the waiting list

export interface Waiting {
  url: string;
  repo: string;
  number: number;
  days: number;
  waits_for: string[];
}

// Open PRs (not drafts, not from bots) from the last 30 days that are older
// than one day and have no check yet, oldest first. Older open PRs are only
// counted (`stale`): they are usually abandoned, and they would fill the list.
export const STALE_DAYS = 30;

export function waitingList(
  prs: GhPr[],
  s: TeamSettings,
  now: number,
  max = 5,
  staleCount?: number,
): { list: Waiting[]; total: number; stale: number } {
  const open = prs.filter((p) => !isBot(p.author));
  const age = (p: GhPr) => now - Date.parse(p.createdAt);
  const all = open
    .filter((p) => age(p) > DAY && age(p) <= STALE_DAYS * DAY)
    .filter((p) => {
      const c = prCheck(p, s, now);
      return !c.ai && !c.human;
    })
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const list = all
    .slice(0, max)
    .map((p) => ({
      url: p.url,
      repo: p.repository.nameWithOwner.split("/")[1] ?? p.repository.nameWithOwner,
      number: p.number,
      days: Math.floor(age(p) / DAY),
      waits_for: (p.reviewRequests?.nodes ?? [])
        .map((r) => r.requestedReviewer?.login ?? r.requestedReviewer?.name)
        .filter((x): x is string => !!x),
    }));
  return { list, total: all.length, stale: staleCount ?? open.filter((p) => age(p) > STALE_DAYS * DAY).length };
}

// ---------------------------------------------------------------- the Slack post

export const pct = (a: number, b: number) => (b ? Math.round((100 * a) / b) : 0);

function esc(t: string): string {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function dur(h: number | null): string {
  if (h === null) return "-";
  if (h < 1) return `${Math.round(h * 60)} min`;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}

export function median(xs: number[]): number | null {
  return quantile(xs, 0.5);
}

export function dayName(week: string): string {
  return new Date(week + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

// "7–13 Dec" or "30 Nov–6 Dec": the full week, Monday to Sunday (UTC).
export function weekRange(week: string): string {
  const a = new Date(week + "T00:00:00Z");
  const b = new Date(a.getTime() + 6 * DAY);
  const m = (d: Date) => d.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" });
  return m(a) === m(b) ? `${a.getUTCDate()}–${b.getUTCDate()} ${m(b)}` : `${a.getUTCDate()} ${m(a)}–${b.getUTCDate()} ${m(b)}`;
}

export function shortDay(week: string): string {
  return new Date(week + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

// 950, 1.2K, 54K, 1.3M
export function compact(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}K`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

// "(last week 259, +27%)": the change against the week before.
export function versus(now: number | null | undefined, prev: number | null | undefined, label = "last week"): string {
  if (prev === null || prev === undefined) return "";
  if (!prev || now === null || now === undefined) return ` (${label} ${prev})`;
  const d = Math.round((100 * (now - prev)) / prev);
  return ` (${label} ${prev}, ${d > 0 ? "+" : d < 0 ? "−" : "±"}${Math.abs(d)}%)`;
}

export interface PersonRow {
  login: string;
  weeks: number[]; // merged PRs in each week, the newest first
  total: number;
  lines: number | null; // lines changed (added + removed) over the weeks, without generated files
  added: number | null; // null: a week from before the split (only the sum is known)
  removed: number | null;
  lines_per_pr: number | null;
  status: [number, number, number, number] | null; // review status of their merged PRs (STATUSES order); null: a week without it
  approved: [number, number]; // PRs of others that they approved: manually, with an AI review
  found: number; // their reviews that found something
}

// Merged PRs for each person in the newest `n` weeks of `weeks` (newest
// first), the largest total first. The size next to the count shows when a
// large count comes from very small PRs.
export function people(weeks: TeamWeek[], n = 4): PersonRow[] {
  const ws = weeks.slice(0, n);
  // Authors, and also people who only reviewed (they show their approvals).
  const logins = new Set(ws.flatMap((w) => [...Object.keys(w.by_author), ...Object.keys(w.approvals ?? {})]));
  return [...logins]
    .map((login) => {
      const counts = ws.map((w) => w.by_author[login]?.[0] ?? 0);
      const total = counts.reduce((x, y) => x + y, 0);
      const known = ws.some((w) => w.by_author[login]?.[2] !== undefined);
      const lines = ws.reduce((x, w) => x + (w.by_author[login]?.[2] ?? 0), 0);
      const split = ws.every((w) => !w.by_author[login] || w.by_author[login][3] !== undefined);
      const added = ws.reduce((x, w) => x + (w.by_author[login]?.[3] ?? 0), 0);
      const removed = ws.reduce((x, w) => x + (w.by_author[login]?.[4] ?? 0), 0);
      return {
        login, weeks: counts, total,
        lines: known ? lines : null,
        added: known && split ? added : null,
        removed: known && split ? removed : null,
        lines_per_pr: total && known ? Math.round(lines / total) : null,
        status: ws.every((w) => !w.by_author[login] || w.by_status)
          ? ws.reduce((acc, w) => acc.map((x, i) => x + (w.by_status?.[login]?.[i] ?? 0)) as [number, number, number, number], [0, 0, 0, 0] as [number, number, number, number])
          : null,
        approved: ws.reduce((acc, w) => [acc[0] + (w.approvals?.[login]?.[0] ?? 0), acc[1] + (w.approvals?.[login]?.[1] ?? 0)] as [number, number], [0, 0] as [number, number]),
        found: ws.reduce((x, w) => x + (w.found[login] ?? 0), 0),
      };
    })
    .sort((x, y) => y.total - x.total || y.weeks[0] - x.weeks[0] || y.approved[0] + y.approved[1] - (x.approved[0] + x.approved[1]) || x.login.localeCompare(y.login));
}

// "+300 −50 lines (50 per PR)", or "350 lines (50 per PR)" before the split.
function linesText(x: PersonRow): string {
  if (x.lines === null) return "";
  const what = x.added !== null && x.removed !== null ? `+${compact(x.added)} −${compact(x.removed)}` : compact(x.lines);
  return ` · ${what} lines (${x.lines_per_pr} per PR)`;
}

export interface RepoRow {
  repo: string;
  now: number;
  prev: number;
}

// The repos with the most merged PRs in two weeks.
export function activeRepos(cur: TeamWeek, prev?: TeamWeek): RepoRow[] {
  const m = new Map<string, RepoRow>();
  const name = (r: string) => r.split("/")[1] ?? r;
  for (const [r, n] of cur.by_repo) m.set(name(r), { repo: name(r), now: n, prev: 0 });
  for (const [r, n] of prev?.by_repo ?? []) {
    const x = m.get(name(r)) ?? { repo: name(r), now: 0, prev: 0 };
    x.prev = n;
    m.set(name(r), x);
  }
  return [...m.values()].sort((x, y) => y.now + y.prev - (x.now + x.prev) || y.now - x.now || x.repo.localeCompare(y.repo));
}

export function reviewersWhoFound(w: TeamWeek): [string, number][] {
  return Object.entries(w.found).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

// The text of the weekly post (Slack mrkdwn) for the full week `w`. `before`:
// the earlier weeks, the newest first.
export function slackText(
  org: string,
  w: TeamWeek,
  before: TeamWeek[],
  waiting: { list: Waiting[]; stale: number; total?: number },
  s: TeamSettings,
  pageUrl?: string,
  deploys?: DeployInfo,
): string[] {
  const p = before[0];
  const out: string[] = [];
  const opened = w.opened ?? null;
  out.push(
    `*${esc(org)} · ${weekRange(w.week)} ${w.week.slice(0, 4)}* (Monday to Sunday, UTC)\n` +
      `*Merged:* ${w.merged} PRs${versus(w.merged, p?.merged, "the week before")}` +
      (opened !== null ? ` · *opened:* ${opened}${versus(opened, p?.opened, "the week before")}` : "") +
      ` · ${w.repos} repos, ${w.people} people` +
      (w.bot_prs ? ` (and ${w.bot_prs} PRs from bots)` : "") +
      "\n" +
      `*Wait for the first review:* median ${dur(w.wait_median ?? null)}, p90 ${dur(w.wait_p90 ?? null)}` +
      (p && p.wait_median !== undefined ? ` (the week before: median ${dur(p.wait_median ?? null)})` : "") +
      "\n" +
      `*Open to merge:* median ${dur(w.hours_median)}, p90 ${dur(w.hours_p90)}` +
      (p ? ` (the week before: median ${dur(p.hours_median)})` : "") +
      (w.lines_median !== null ? ` · median size ${Math.round(w.lines_median)} lines` : "") +
      "\n" +
      `*Reviewed before the merge:* ${pct(w.checked, w.merged)}% (AI review ${pct(w.ai, w.merged)}%, human review ${pct(w.human, w.merged)}%)` +
      (p ? ` · the week before ${pct(p.checked, p.merged)}%` : "") +
      ` · merged in less than 10 minutes with no review: ${w.fast_unchecked}` +
      (w.risky ? ` · risky PRs (${s.risky.join(", ")}) with a human review: ${w.risky_human} of ${w.risky}` : "") +
      (w.status && w.merged
        ? `\n*Review status:* AI review + approval ${pct(w.status[0], w.merged)}%` +
          (p?.status && p.merged ? ` (the week before ${pct(p.status[0], p.merged)}%)` : "") +
          ` · AI review only ${pct(w.status[1], w.merged)}% · approval only ${pct(w.status[2], w.merged)}% · no review ${pct(w.status[3], w.merged)}%` +
          (w.quick_large ? ` · large PRs (more than ${LARGE_PR_LINES} lines) approved less than 5 minutes after they opened: ${w.quick_large}` : "")
        : ""),
  );
  if (deploys && deploys.status !== "no_access" && deploys.repos_with_deploys) {
    const d = deploys.weeks[w.week]?.deploys ?? 0;
    const dp = p ? (deploys.weeks[p.week]?.deploys ?? 0) : undefined;
    out[0] +=
      `\n*Prod deploys:* ${d}${versus(d, dp, "the week before")} in ${deploys.weeks[w.week]?.repos ?? 0} repos` +
      (deploys.status === "pending" ? ` (first read: ${deploys.repos_scanned} of ${deploys.repos_total} repos)` : "");
  }
  const four = [w, ...before].slice(0, 4);
  const ppl = people(four).slice(0, 15);
  if (ppl.length) {
    out.push(
      `*Merged PRs by person, last ${four.length} week${four.length === 1 ? "" : "s"}* (total: ${four.map((x) => weekRange(x.week)).join(" · ")} · lines added and removed):\n` +
        ppl.map((x) => `• ${esc(x.login)}: *${x.total}*: ${x.weeks.join(" · ")}${linesText(x)}`).join("\n"),
    );
  }
  const approvers = ppl.length ? people(four).filter((x) => x.approved[0] + x.approved[1] > 0) : [];
  if (approvers.length) {
    approvers.sort((x, y) => y.approved[0] + y.approved[1] - (x.approved[0] + x.approved[1]) || x.login.localeCompare(y.login));
    out.push(
      `*PRs of others approved, last ${four.length} week${four.length === 1 ? "" : "s"}* (manually · with an AI review):\n` +
        approvers.slice(0, 15).map((x) => `• ${esc(x.login)}: ${x.approved[0]} · ${x.approved[1]}`).join("\n") +
        (four.some((x) => x.bot_approvals) ? `\n(and ${four.reduce((n, x) => n + (x.bot_approvals ?? 0), 0)} PRs approved by bots)` : ""),
    );
  }
  const repos = activeRepos(w, p).slice(0, 8);
  if (repos.length) {
    out.push(`*Most active repos* (merged PRs, ${weekRange(w.week)} · ${p ? weekRange(p.week) : "the week before"}):\n` + repos.map((r) => `• ${esc(r.repo)}: ${r.now} · ${r.prev}`).join("\n"));
  }
  const stale = waiting.stale ? `${waiting.stale} open PRs are older than ${STALE_DAYS} days. Close the ones that nobody needs.` : "";
  if (waiting.list.length) {
    out.push(
      "*Waiting for a review* (open for more than 1 day, no review yet):\n" +
        waiting.list
          .map((x) => `• <${esc(x.url)}|${esc(x.repo)}#${x.number}> ${x.days} day${x.days === 1 ? "" : "s"}` + (x.waits_for.length ? `, waits for ${esc(x.waits_for.join(", "))}` : ""))
          .join("\n") +
        (stale ? "\n" + stale : ""),
    );
  } else if (stale) {
    out.push(stale);
  }
  const found = reviewersWhoFound(w);
  if (found.length) out.push(`*Thanks* for reviews that found something (changes requested or review comments): ${found.map(([k, n]) => `${esc(k)} (${n})`).join(", ")}`);
  if (pageUrl) out.push(`<${esc(pageUrl)}|More on tokstats.dev>`);
  return out;
}

export function slackPayload(parts: string[]): unknown {
  return {
    text: parts[0].split("\n").slice(0, 2).join(" · ").replace(/\*/g, ""),
    blocks: parts.map((p) => ({ type: "section", text: { type: "mrkdwn", text: p.slice(0, 2900) } })),
  };
}

// A Worker for one team (TEAM_HOME, for a team on its own domain): / is the team
// page, and /t/ORG goes to /. The secret screen link /t/ORG/KEY stays.
export function teamHome(org: string | undefined, path: string): "page" | "redirect" | null {
  if (!org) return null;
  if (path === "/") return "page";
  return path.toLowerCase() === `/t/${org.toLowerCase()}` ? "redirect" : null;
}

// A stored week from an older version: a person without lines added and removed
// (v0.6.3), or no review status and approvals. The hourly update
// computes it again from GitHub.
export function oldWeek(w: TeamWeek): boolean {
  return !w.by_status || !w.approvals || Object.values(w.by_author ?? {}).some((a) => a[3] === undefined || a[4] === undefined);
}

// ---------------------------------------------------------------- deployment frequency (DORA)
//
// A prod deploy is a successful run of a deploy workflow (GitHub Actions) on
// the default branch, from a release, or for a version tag. A run on another
// branch (for example dev) is not a prod deploy.

export interface GhWorkflow {
  id: number;
  name: string;
  path: string;
  state?: string;
}

export interface GhRun {
  id: number;
  name?: string | null;
  display_title?: string | null;
  head_branch: string | null;
  event: string;
  conclusion: string | null;
  created_at: string;
}

// Deploy workflows: active, and the name or the file matches the setting.
// Workflows for tests, e2e, previews and lint are not deploys, also when
// their name has "deploy" in it.
export function deployWorkflows(list: GhWorkflow[], s: TeamSettings): GhWorkflow[] {
  const re = new RegExp(s.deploy_workflow, "i");
  const not = /\b(e2e|tests?|preview|lint|pr[-_ ]?check)\b/i;
  return list
    .filter((w) => (w.state ?? "active") === "active")
    .filter((w) => re.test(w.name) || re.test(w.path))
    .filter((w) => !not.test(w.name) && !not.test(w.path.split("/").pop() ?? ""))
    .map((w) => ({ id: w.id, name: w.name, path: w.path }));
}

export function isProdRun(run: GhRun, defaultBranch: string): boolean {
  if (run.conclusion !== "success") return false;
  if (run.event === "release") return true;
  const branch = run.head_branch ?? "";
  if (branch === defaultBranch) return true;
  if (/^v?\d+\.\d+(\.\d+)?([-+.][\w.]+)?$/.test(branch)) return true; // a version tag
  // A manual deploy ("Deploy prod", "manual deploy to production") from another branch.
  return run.event === "workflow_dispatch" && /\bprod(uction)?\b/i.test(`${run.name ?? ""} ${run.display_title ?? ""}`);
}

export interface DeployWeek {
  deploys: number;
  repos: number; // repos with one or more prod deploys in the week
}

export function deploysByWeek(rows: { repo: string; at: number }[]): Record<string, DeployWeek> {
  const out: Record<string, { deploys: number; repos: Set<string> }> = {};
  for (const r of rows) {
    const w = (out[weekOf(r.at)] ??= { deploys: 0, repos: new Set() });
    w.deploys += 1;
    w.repos.add(r.repo);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { deploys: v.deploys, repos: v.repos.size }]));
}

export interface DeployInfo {
  status: "ok" | "no_access" | "pending";
  weeks: Record<string, DeployWeek>;
  repos_with_deploys: number; // repos that have a deploy workflow
  repos_scanned: number; // repos that the server read one or more times
  repos_total: number;
}

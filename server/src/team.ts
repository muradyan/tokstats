// Teams: a weekly summary of the merged PRs of one GitHub organization that
// installed the tokstats.dev GitHub App. An admin of the organization sets it
// up (`tokstats team setup ORG`); the Worker posts it to a Slack channel every
// Monday. The summary rewards the behavior that the team wants:
// - an independent check before the merge (an AI review or a human review);
// - a human review on risky PRs (database, auth, infrastructure);
// - recognition, not a rank: reviews that found something, and people whose
//   PRs all had a check.
// There is no count of PRs or reviews for each person, because people can game
// these counts.

import { prSize } from "./layers";

export interface TeamSettings {
  ai_marker: string; // regular expression (case-insensitive) for the first line of an AI review comment
  ai_bots: string[]; // bot logins whose review or comment is an AI review
  ai_ignore: string; // regular expression: a bot comment that matches it is not a review (for example a setup error)
  risky: string[]; // layers that need a human review
  post_hour: number; // the hour (UTC) on Monday for the Slack post
}

export const DEFAULT_SETTINGS: TeamSettings = {
  ai_marker: "^\\W*(independent\\s+)?AI review",
  ai_bots: ["claude", "coderabbitai", "copilot-pull-request-reviewer", "github-copilot"],
  ai_ignore: "More than one Claude organization|none has been chosen|not (yet )?(set up|connected|enabled)",
  risky: ["database", "auth", "infrastructure"],
  post_hour: 8,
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

export const MERGED_QUERY = `query($q: String!, $after: String) { search(type: ISSUE, query: $q, first: 50, after: $after) {
  issueCount pageInfo { hasNextPage endCursor }
  nodes { ... on PullRequest { ${PR_FIELDS} files(first: 100) { nodes { path additions deletions } } } } } }`;

export const OPEN_QUERY = `query($q: String!, $after: String) { search(type: ISSUE, query: $q, first: 50, after: $after) {
  issueCount pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${PR_FIELDS} reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login } ... on Team { name } ... on Bot { login } } } } } } } }`;

type Gql = (query: string, variables: Record<string, unknown>) => Promise<any>;

async function search(gql: Gql, q: string): Promise<{ count: number; prs: GhPr[] }> {
  const prs: GhPr[] = [];
  let after: string | null = null;
  let count = 0;
  for (let page = 0; page < 20; page++) {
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
  const found = new Set<string>();
  for (const r of pr.reviews?.nodes ?? []) {
    if (r.state === "PENDING" || !before(r.submittedAt)) continue;
    const who = lc(r.author?.login);
    if (isAi(who, r.body)) {
      ai = true;
      continue;
    }
    if (isBot(r.author) || !who || who === author) continue;
    human = true;
    if (r.state === "CHANGES_REQUESTED" || (r.comments?.totalCount ?? 0) > 0) found.add(r.author!.login);
  }
  for (const c of pr.comments?.nodes ?? []) {
    if (!before(c.createdAt)) continue;
    if (isAi(lc(c.author?.login), c.body)) ai = true;
  }
  return { ai, human, found: [...found] };
}

// ---------------------------------------------------------------- the week

export interface TeamWeek {
  week: string; // Monday, YYYY-MM-DD (UTC)
  merged: number; // merged PRs by people (bots left out)
  bot_prs: number;
  repos: number;
  people: number;
  checked: number; // an AI review or a human review before the merge
  ai: number;
  human: number;
  risky: number;
  risky_human: number;
  fast_unchecked: number; // merged in less than 10 minutes, with no check
  hours_median: number | null;
  hours_p90: number | null;
  lines_median: number | null;
  by_repo: [string, number, number][]; // repo, merged, checked
  by_author: Record<string, [number, number]>; // login: merged, checked
  found: Record<string, number>; // reviewer: PRs where the review found something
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
  const byAuthor: Record<string, [number, number]> = {};
  const found: Record<string, number> = {};
  const hours: number[] = [];
  const lines: number[] = [];
  const w: TeamWeek = {
    week, merged: 0, bot_prs: 0, repos: 0, people: 0, checked: 0, ai: 0, human: 0, risky: 0, risky_human: 0,
    fast_unchecked: 0, hours_median: null, hours_p90: null, lines_median: null, by_repo: [], by_author: byAuthor, found,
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
    const a = (byAuthor[pr.author!.login] ??= [0, 0]);
    a[0] += 1;
    if (ok) a[1] += 1;
    for (const f of c.found) found[f] = (found[f] ?? 0) + 1;
  }
  w.repos = repo.size;
  w.people = Object.keys(byAuthor).length;
  w.by_repo = [...repo].map(([k, v]) => [k, v[0], v[1]] as [string, number, number]).sort((a, b) => b[1] - a[1]);
  w.hours_median = round1(quantile(hours, 0.5));
  w.hours_p90 = round1(quantile(hours, 0.9));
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

export function waitingList(prs: GhPr[], s: TeamSettings, now: number, max = 5, staleCount?: number): { list: Waiting[]; stale: number } {
  const open = prs.filter((p) => !isBot(p.author));
  const age = (p: GhPr) => now - Date.parse(p.createdAt);
  const list = open
    .filter((p) => age(p) > DAY && age(p) <= STALE_DAYS * DAY)
    .filter((p) => {
      const c = prCheck(p, s, now);
      return !c.ai && !c.human;
    })
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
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
  return { list, stale: staleCount ?? open.filter((p) => age(p) > STALE_DAYS * DAY).length };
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

// People whose merged PRs all had a check, for `n` weeks in a row up to `w`.
function streak(login: string, w: TeamWeek, before: TeamWeek[]): number {
  let n = 0;
  for (const x of [w, ...before]) {
    const a = x.by_author[login];
    if (!a || a[0] === 0 || a[1] < a[0]) break;
    n += 1;
  }
  return n;
}

export interface Recognition {
  found: [string, number][]; // reviewer, PRs where the review found something
  all_checked: { login: string; prs: number; weeks: number }[]; // 3 or more PRs, all checked
  repos: string[]; // 5 or more PRs, all checked
}

// Recognition, not a rank: the lists are sorted, but the page and the post
// show no place numbers and no counts of PRs or reviews against each other.
export function recognition(w: TeamWeek, before: TeamWeek[]): Recognition {
  return {
    found: Object.entries(w.found).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    all_checked: Object.entries(w.by_author)
      .filter(([, [m, c]]) => m >= 3 && c === m)
      .map(([login, [prs]]) => ({ login, prs, weeks: streak(login, w, before) }))
      .sort((a, b) => b.weeks - a.weeks || b.prs - a.prs || a.login.localeCompare(b.login)),
    repos: w.by_repo.filter(([, m, c]) => m >= 5 && c === m).map(([r]) => r.split("/")[1] ?? r),
  };
}

// The text of the weekly post (Slack mrkdwn). `before`: the earlier weeks, the
// newest first, for the 4-week median and the streaks.
export function slackText(
  org: string,
  w: TeamWeek,
  before: TeamWeek[],
  waiting: { list: Waiting[]; stale: number },
  s: TeamSettings,
  pageUrl?: string,
): string[] {
  const out: string[] = [];
  const base = median(before.slice(0, 4).filter((x) => x.merged).map((x) => pct(x.checked, x.merged)));
  const cov = pct(w.checked, w.merged);
  const trend = base === null ? "" : ` (the 4-week median is ${Math.round(base)}%)`;
  out.push(
    `*${esc(org)} · the week of ${dayName(w.week)}*\n` +
      `*Checked before the merge: ${cov}%* of ${w.merged} merged PRs${trend}\n` +
      `AI review: ${pct(w.ai, w.merged)}% · human review: ${pct(w.human, w.merged)}%\n` +
      (w.risky ? `Risky PRs (${s.risky.join(", ")}) with a human review: ${w.risky_human} of ${w.risky}\n` : "") +
      `Merged in less than 10 minutes with no check: ${w.fast_unchecked}`,
  );
  out.push(
    `*Flow:* ${w.merged} PRs merged in ${w.repos} repos by ${w.people} people` +
      (w.bot_prs ? ` (and ${w.bot_prs} from bots)` : "") +
      ` · open to merge: median ${dur(w.hours_median)}, p90 ${dur(w.hours_p90)}` +
      (w.lines_median !== null ? ` · median size ${Math.round(w.lines_median)} lines` : ""),
  );
  const stale = waiting.stale ? `${waiting.stale} open PRs are older than ${STALE_DAYS} days. Close the ones that nobody needs.` : "";
  if (waiting.list.length) {
    out.push(
      "*Waiting for a check* (open for more than 1 day, no review yet):\n" +
        waiting.list
          .map((x) => `• <${esc(x.url)}|${esc(x.repo)}#${x.number}> ${x.days} day${x.days === 1 ? "" : "s"}` + (x.waits_for.length ? `, waits for ${esc(x.waits_for.join(", "))}` : ""))
          .join("\n") +
        (stale ? "\n" + stale : ""),
    );
  } else if (stale) {
    out.push(stale);
  }
  const thanks: string[] = [];
  const r = recognition(w, before);
  if (r.found.length) {
    thanks.push(`Reviews that found something (changes requested or review comments): ${r.found.map(([k, n]) => `${esc(k)} (${n})`).join(", ")}`);
  }
  if (r.all_checked.length) {
    thanks.push(`All PRs checked (3 or more PRs): ${r.all_checked.map((x) => `${esc(x.login)} (${x.prs} PRs${x.weeks > 1 ? `, ${x.weeks} weeks in a row` : ""})`).join(", ")}`);
  }
  if (r.repos.length) thanks.push(`Repos with all PRs checked (5 or more PRs): ${esc(r.repos.slice(0, 8).join(", "))}`);
  if (thanks.length) out.push("*Thanks*\n" + thanks.map((t) => "• " + t).join("\n"));
  if (pageUrl) out.push(`<${esc(pageUrl)}|More on tokstats.dev>`);
  return out;
}

export function slackPayload(parts: string[]): unknown {
  return {
    text: parts[0].split("\n").slice(0, 2).join(" · ").replace(/\*/g, ""),
    blocks: parts.map((p) => ({ type: "section", text: { type: "mrkdwn", text: p.slice(0, 2900) } })),
  };
}

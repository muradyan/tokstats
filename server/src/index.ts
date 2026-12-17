// tokstats.dev: one Cloudflare Worker with a D1 database.

import { renderCard } from "./card";
import {
  BATCH,
  GitHubBusy,
  GitHubEnv,
  LINK_FILE,
  LinkError,
  appConfigured,
  checkGist,
  checkPrs,
  fetchFacts,
  NoAccess,
  forgetInstallations,
  graphql,
  installUrl,
  oauthConfigured,
  oauthUrl,
  oauthUser,
  orgRole,
  orgToken,
  restGet,
  installationAccount,
  prOwner,
} from "./github";
import { CaseInput, CaseStudy, Effort, MAX_CASES, checkCases } from "./cases";
import { TeamLive, appPage, homePage, notFoundPage, privacyPage, profilePage, signedOutPage, teamNoAccessPage, teamScreenPage } from "./page";
import { Profile, PrState, computeProfile } from "./profile";
import { BadRow, DayRow, MAX_ROWS, PR_URL, checkRow } from "./rows";
import {
  BadSettings,
  DEFAULT_SETTINGS,
  TeamSettings,
  TeamWeek,
  addWeeks,
  checkSettings,
  computeWeek,
  DeployInfo,
  GhRun,
  GhWorkflow,
  deployWorkflows,
  deploysByWeek,
  isProdRun,
  oldWeek,
  openPrs,
  slackPayload,
  slackText,
  storedSettings,
  teamHome,
  waitingList,
  weekOf,
} from "./team";

export interface Env extends GitHubEnv {
  DB: D1Database;
  SECRETS_KEY?: string; // base64, 32 bytes: encrypts the Slack webhook URLs of teams
  SLACK_WEBHOOK_PREFIX?: string; // a test sets a local mock
  HTTPS_ONLY?: string; // "0": no redirect from http to https (wrangler dev in the tests)
  TEAM_HOME?: string; // one organization: the Worker shows only its team page, at / (a team on its own domain)
}

const LINK_TTL_MS = 10 * 60_000;
const RECHECK_OPEN_MS = 24 * 3600_000;
const RECHECK_UNKNOWN_MS = 7 * 24 * 3600_000;
const MAX_BODY = 4 * 1024 * 1024;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const HOST = /^[A-Za-z0-9_.@:+-]{1,64}$/;

// ---------------------------------------------------------------- helpers

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": status === 200 ? "public, max-age=300" : "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function err(message: string, status = 400): Response {
  return json({ error: message }, status);
}

function randomToken(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function readJson(req: Request): Promise<any> {
  const len = Number(req.headers.get("Content-Length") ?? "0");
  if (len > MAX_BODY) throw new BadRow("the request is too large");
  const text = await req.text();
  if (text.length > MAX_BODY) throw new BadRow("the request is too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRow("the body is not valid JSON");
  }
}

interface Auth {
  userId: number;
  login: string;
  public: number;
  hash: string;
}

async function auth(req: Request, env: Env): Promise<Auth | null> {
  const h = req.headers.get("Authorization") ?? "";
  const m = /^Bearer (tsk_[A-Za-z0-9_-]{20,100})$/.exec(h);
  if (!m) return null;
  const hash = await sha256(m[1]);
  const row = await env.DB.prepare(
    "SELECT u.id AS id, u.login AS login, u.public AS public FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.hash = ?",
  )
    .bind(hash)
    .first<{ id: number; login: string; public: number }>();
  if (!row) return null;
  await env.DB.prepare("UPDATE tokens SET last_used = ? WHERE hash = ?").bind(Date.now(), hash).run();
  return { userId: row.id, login: row.login, public: row.public, hash };
}

// ---------------------------------------------------------------- profile and PR check

// The other GitHub accounts of a person (`tokstats logins add`).
async function otherLogins(env: Env, userId: number): Promise<string[]> {
  const r = await env.DB.prepare("SELECT login FROM logins WHERE user_id = ? ORDER BY added")
    .bind(userId)
    .all<{ login: string }>();
  return r.results.map((x) => x.login);
}

export async function recomputeProfile(env: Env, userId: number): Promise<Profile | null> {
  const user = await env.DB.prepare("SELECT login FROM users WHERE id = ?").bind(userId).first<{ login: string }>();
  if (!user) return null;
  const days = await env.DB.prepare("SELECT data FROM days WHERE user_id = ?").bind(userId).all<{ data: string }>();
  const prs = await env.DB.prepare(
    "SELECT p.url AS url, p.state AS state, p.merged AS merged, p.author AS author, p.merged_at AS merged_at, f.additions AS additions, f.deletions AS deletions, f.files AS files, f.layers AS layers, f.reviews AS reviews, f.changes_requested AS changes_requested, f.merged_by_other AS merged_by_other, f.hours_to_merge AS hours_to_merge FROM prs p LEFT JOIN pr_facts f ON f.url = p.url AND f.readable = 1 WHERE p.user_id = ?",
  )
    .bind(userId)
    .all<PrState>();
  const rows = days.results.map((r) => JSON.parse(r.data) as DayRow);
  const profile = computeProfile(user.login, rows, prs.results, new Date(), await otherLogins(env, userId));
  profile.cases = await caseStudies(env, userId);
  await env.DB.prepare("UPDATE users SET profile = ?, profile_updated = ? WHERE id = ?")
    .bind(JSON.stringify(profile), Date.now(), userId)
    .run();
  return profile;
}

// Check PRs on GitHub: never checked ones first, then OPEN ones after 24 hours,
// then UNKNOWN ones after 7 days. Returns the ids of the users with changes.
export async function verifyPrs(env: Env, limit: number, userId?: number): Promise<Set<number>> {
  const changed = new Set<number>();
  if (!env.GITHUB_TOKEN && !appConfigured(env)) return changed;
  const now = Date.now();
  const where = userId === undefined ? "" : " AND user_id = ?";
  const q = `SELECT user_id, url FROM prs WHERE (state IS NULL OR (state = 'OPEN' AND checked < ?) OR (state = 'UNKNOWN' AND checked < ?))${where} ORDER BY state IS NOT NULL, checked LIMIT ?`;
  const stmt = env.DB.prepare(q);
  const due = await (userId === undefined
    ? stmt.bind(now - RECHECK_OPEN_MS, now - RECHECK_UNKNOWN_MS, limit)
    : stmt.bind(now - RECHECK_OPEN_MS, now - RECHECK_UNKNOWN_MS, userId, limit)
  ).all<{ user_id: number; url: string }>();
  const rows = due.results;
  const urls = [...new Set(rows.map((r) => r.url))];
  for (let i = 0; i < urls.length; i += BATCH) {
    const results = await checkPrs(env, urls.slice(i, i + BATCH));
    const updates = results.map((r) =>
      env.DB.prepare("UPDATE prs SET state = ?, merged = ?, author = ?, merged_at = ?, checked = ? WHERE url = ?").bind(
        r.state,
        r.merged ? 1 : 0,
        r.author,
        r.merged_at,
        now,
        r.url,
      ),
    );
    if (updates.length) await env.DB.batch(updates);
  }
  for (const r of rows) changed.add(r.user_id);
  return changed;
}

// Read the facts of these PRs on GitHub and store them.
async function storeFacts(env: Env, urls: string[], now = Date.now()): Promise<void> {
  for (let i = 0; i < urls.length; i += 100) {
    const facts = await fetchFacts(env, urls.slice(i, i + 100));
    await env.DB.batch(
      facts.map((f) =>
        env.DB.prepare(
          "INSERT INTO pr_facts (url, readable, additions, deletions, files, generated_files, layers, reviews, changes_requested, reviewers, hours_to_merge, merged_by_other, is_private, title, fetched) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(url) DO UPDATE SET readable = excluded.readable, additions = excluded.additions, deletions = excluded.deletions, files = excluded.files, generated_files = excluded.generated_files, layers = excluded.layers, reviews = excluded.reviews, changes_requested = excluded.changes_requested, reviewers = excluded.reviewers, hours_to_merge = excluded.hours_to_merge, merged_by_other = excluded.merged_by_other, is_private = excluded.is_private, title = excluded.title, fetched = excluded.fetched",
        ).bind(
          f.url,
          f.readable ? 1 : 0,
          f.additions ?? null,
          f.deletions ?? null,
          f.files ?? null,
          f.generated_files ?? null,
          f.layers ? JSON.stringify(f.layers) : null,
          f.reviews ?? null,
          f.changes_requested ?? null,
          f.reviewers ?? null,
          f.hours_to_merge ?? null,
          f.merged_by_other === undefined ? null : f.merged_by_other ? 1 : 0,
          f.is_private === undefined ? null : f.is_private ? 1 : 0,
          f.title ?? null,
          now,
        ),
      ),
    );
  }
}

// Read the facts of merged PRs that have none yet (size, layers, reviews),
// and try again after 7 days for a PR that GitHub did not give.
export async function updateFacts(env: Env, limit: number): Promise<Set<number>> {
  const users = new Set<number>();
  if (!env.GITHUB_TOKEN && !appConfigured(env)) return users;
  const now = Date.now();
  const due = await env.DB.prepare(
    "SELECT DISTINCT p.url AS url FROM prs p LEFT JOIN pr_facts f ON f.url = p.url WHERE p.state = 'MERGED' AND (f.url IS NULL OR (f.readable = 0 AND f.fetched < ?)) LIMIT ?",
  )
    .bind(now - RECHECK_UNKNOWN_MS, limit)
    .all<{ url: string }>();
  const urls = due.results.map((r) => r.url);
  if (!urls.length) return users;
  await storeFacts(env, urls, now);
  // The users who uploaded these PRs get a new profile.
  for (let i = 0; i < urls.length; i += 90) {
    const part = urls.slice(i, i + 90);
    const r = await env.DB.prepare(`SELECT DISTINCT user_id FROM prs WHERE url IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<{ user_id: number }>();
    for (const x of r.results) users.add(x.user_id);
  }
  return users;
}

// ---------------------------------------------------------------- API

async function linkStart(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req);
  const login = String(body?.login ?? "");
  const host = String(body?.host ?? "");
  if (!LOGIN.test(login)) return err("login is not a valid GitHub login");
  if (!HOST.test(host)) return err("host is not a valid name");
  const now = Date.now();
  await env.DB.prepare("DELETE FROM link_codes WHERE expires < ?").bind(now).run();
  const id = randomToken(16);
  const code = "tokstats-link-" + randomToken(24);
  await env.DB.prepare("INSERT INTO link_codes (id, code, login, host, expires) VALUES (?, ?, ?, ?, ?)")
    .bind(id, code, login, host, now + LINK_TTL_MS)
    .run();
  return json({ id, code, file: LINK_FILE, expires_in: LINK_TTL_MS / 1000 });
}

async function linkFinish(req: Request, env: Env, origin: string): Promise<Response> {
  const body = await readJson(req);
  const id = String(body?.id ?? "");
  const gistId = String(body?.gist_id ?? "");
  const link = await env.DB.prepare("SELECT code, login, host, expires FROM link_codes WHERE id = ?")
    .bind(id)
    .first<{ code: string; login: string; host: string; expires: number }>();
  if (!link || link.expires < Date.now()) return err("the link code is not known or is too old; run `tokstats link` again");
  // One try for each code.
  await env.DB.prepare("DELETE FROM link_codes WHERE id = ?").bind(id).run();
  let gh: { id: number; login: string };
  try {
    gh = await checkGist(env, gistId, link.login, link.code, link.expires - LINK_TTL_MS);
  } catch (e) {
    if (e instanceof LinkError) return err(e.message, 403);
    if (e instanceof GitHubBusy) return err(e.message, 503);
    throw e;
  }
  const now = Date.now();
  // An account that `tokstats logins add` added to a person: the host links to that person.
  const owner = await env.DB.prepare(
    "SELECT u.id AS id, u.login AS login, u.public AS public FROM logins l JOIN users u ON u.id = l.user_id WHERE l.github_id = ?",
  )
    .bind(gh.id)
    .first<{ id: number; login: string; public: number }>();
  let user: { id: number; login: string; public: number };
  if (owner) {
    await env.DB.prepare("UPDATE logins SET login = ? WHERE github_id = ?").bind(gh.login, gh.id).run();
    user = owner;
  } else {
    // A login that GitHub gave to a new account: the old account keeps its rows
    // under a changed login until it links again.
    await env.DB.prepare("UPDATE users SET login = login || '~' || github_id WHERE login = ? AND github_id != ?")
      .bind(gh.login, gh.id)
      .run();
    await env.DB.prepare(
      "INSERT INTO users (github_id, login, created) VALUES (?, ?, ?) ON CONFLICT(github_id) DO UPDATE SET login = excluded.login",
    )
      .bind(gh.id, gh.login, now)
      .run();
    user = (await env.DB.prepare("SELECT id, login, public FROM users WHERE github_id = ?")
      .bind(gh.id)
      .first<{ id: number; login: string; public: number }>())!;
  }
  const token = "tsk_" + randomToken(32);
  await env.DB.prepare("INSERT INTO tokens (hash, user_id, name, created) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), user.id, link.host, now)
    .run();
  return json({ token, login: user.login, public: !!user.public, url: `${origin}/u/${user.login}` });
}

async function putDays(req: Request, env: Env, a: Auth, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson(req);
  const raw = body?.days;
  if (!Array.isArray(raw)) return err("days must be a list");
  if (raw.length > MAX_ROWS) return err(`send ${MAX_ROWS} days or less in one request`);
  const rows: DayRow[] = [];
  for (let i = 0; i < raw.length; i++) {
    try {
      rows.push(checkRow(raw[i]));
    } catch (e) {
      if (e instanceof BadRow) return err(`row ${i}: ${e.message}`);
      throw e;
    }
  }
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  const urls = new Set<string>();
  for (const r of rows) {
    stmts.push(
      env.DB.prepare(
        "INSERT INTO days (user_id, host, date, data, received) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, host, date) DO UPDATE SET data = excluded.data, received = excluded.received",
      ).bind(a.userId, r.host, r.date, JSON.stringify(r), now),
    );
    for (const u of r.prs) urls.add(u);
  }
  for (const u of urls) {
    stmts.push(env.DB.prepare("INSERT OR IGNORE INTO prs (user_id, url) VALUES (?, ?)").bind(a.userId, u));
  }
  for (let i = 0; i < stmts.length; i += 200) await env.DB.batch(stmts.slice(i, i + 200));
  const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM prs WHERE user_id = ? AND state IS NULL")
    .bind(a.userId)
    .first<{ n: number }>();
  ctx.waitUntil(
    (async () => {
      try {
        await verifyPrs(env, 400, a.userId);
        await updateFacts(env, 200);
      } finally {
        await recomputeProfile(env, a.userId);
      }
    })(),
  );
  return json({
    written: rows.length,
    prs_to_check: pending?.n ?? 0,
    logins: await otherLogins(env, a.userId),
    ...(await unreadable(env, a.userId)),
  });
}

async function me(env: Env, a: Auth, origin: string): Promise<Response> {
  const hosts = await env.DB.prepare(
    "SELECT host, COUNT(*) AS days, MAX(date) AS last_day, MAX(received) AS received FROM days WHERE user_id = ? GROUP BY host ORDER BY host",
  )
    .bind(a.userId)
    .all();
  const prs = await env.DB.prepare(
    "SELECT COUNT(*) AS total, SUM(state IS NOT NULL) AS checked, SUM(merged = 1 AND (lower(author) = lower(?) OR lower(author) IN (SELECT lower(login) FROM logins WHERE user_id = ?))) AS merged FROM prs WHERE user_id = ?",
  )
    .bind(a.login, a.userId, a.userId)
    .first();
  const tokens = await env.DB.prepare("SELECT name, created, last_used FROM tokens WHERE user_id = ? ORDER BY created")
    .bind(a.userId)
    .all();
  return json({
    login: a.login,
    public: !!a.public,
    url: `${origin}/u/${a.login}`,
    logins: await otherLogins(env, a.userId),
    hosts: hosts.results,
    prs: { ...(prs as object), ...(await unreadable(env, a.userId)) },
    tokens: tokens.results,
  });
}

// PRs that the server cannot read, by owner, and the link to the GitHub App.
async function unreadable(env: Env, userId: number): Promise<{ not_readable: number; not_readable_owners: string[]; install_url: string | null }> {
  const r = await env.DB.prepare("SELECT url FROM prs WHERE user_id = ? AND state = 'UNKNOWN'").bind(userId).all<{ url: string }>();
  const owners = new Map<string, string>();
  for (const { url } of r.results) {
    const o = prOwner(url);
    if (o && !owners.has(o)) owners.set(o, url.split("/")[3]);
  }
  return { not_readable: r.results.length, not_readable_owners: [...owners.values()].sort(), install_url: installUrl(env) };
}

async function setVisibility(req: Request, env: Env, a: Auth, origin: string): Promise<Response> {
  const body = await readJson(req);
  if (typeof body?.public !== "boolean") return err("public must be true or false");
  await env.DB.prepare("UPDATE users SET public = ? WHERE id = ?").bind(body.public ? 1 : 0, a.userId).run();
  return json({ public: body.public, url: `${origin}/u/${a.login}` });
}

// ---------------------------------------------------------------- case studies

async function caseStudies(env: Env, userId: number): Promise<CaseStudy[]> {
  const r = await env.DB.prepare(
    "SELECT c.url AS url, c.problem AS problem, c.hard_part AS hard_part, c.result AS result, c.effort AS effort, p.merged_at AS merged_at, f.additions AS additions, f.deletions AS deletions, f.files AS files, f.layers AS layers, f.is_private AS is_private, f.title AS title FROM cases c LEFT JOIN prs p ON p.user_id = c.user_id AND p.url = c.url LEFT JOIN pr_facts f ON f.url = c.url AND f.readable = 1 WHERE c.user_id = ? ORDER BY c.position",
  )
    .bind(userId)
    .all<Record<string, any>>();
  return r.results.map((c) => {
    const pub = c.is_private === 0; // not known yet: private
    const m = PR_URL.exec(c.url);
    return {
      public: pub,
      title: pub ? c.title ?? null : null,
      url: pub ? c.url : null,
      repo: pub && m ? `${m[1]}/${m[2]}` : null,
      merged_at: c.merged_at ?? null,
      lines: c.files === null || c.files === undefined ? null : (c.additions ?? 0) + (c.deletions ?? 0),
      files: c.files ?? null,
      layers: c.layers ? (JSON.parse(c.layers) as string[]) : [],
      problem: c.problem,
      hard_part: c.hard_part,
      result: c.result,
      effort: c.effort ? (JSON.parse(c.effort) as Effort) : null,
    };
  });
}

async function getCases(env: Env, a: Auth): Promise<Response> {
  const r = await env.DB.prepare(
    "SELECT url, problem, hard_part, result, effort FROM cases WHERE user_id = ? ORDER BY position",
  )
    .bind(a.userId)
    .all<Record<string, any>>();
  return json({
    max: MAX_CASES,
    cases: r.results.map((c) => ({ ...c, effort: c.effort ? JSON.parse(c.effort) : null })),
  });
}

// Replace the list of case studies. Each PR must be a merged PR of the person,
// as the server's own GitHub check says.
async function putCases(req: Request, env: Env, a: Auth): Promise<Response> {
  const cases: CaseInput[] = checkCases(await readJson(req));
  const authors = [a.login, ...(await otherLogins(env, a.userId))].map((l) => l.toLowerCase());
  for (const [i, c] of cases.entries()) {
    const p = await env.DB.prepare("SELECT merged, author FROM prs WHERE user_id = ? AND url = ?")
      .bind(a.userId, c.url)
      .first<{ merged: number; author: string | null }>();
    if (!p) return err(`case ${i}: the server does not know this PR; run \`tokstats upload\` first`);
    if (!p.merged || !authors.includes((p.author ?? "").toLowerCase())) {
      return err(`case ${i}: the PR is not a merged PR with you as the author`);
    }
  }
  const now = Date.now();
  // Fresh facts for these PRs: the server must know if the repository is public.
  if (cases.length) await storeFacts(env, cases.map((c) => c.url), now);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM cases WHERE user_id = ?").bind(a.userId),
    ...cases.map((c, i) =>
      env.DB.prepare(
        "INSERT INTO cases (user_id, url, position, problem, hard_part, result, effort, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(a.userId, c.url, i, c.problem, c.hard_part, c.result, c.effort ? JSON.stringify(c.effort) : null, now),
    ),
  ]);
  const profile = await recomputeProfile(env, a.userId);
  return json({ cases: profile?.cases ?? [] });
}

async function deleteMe(env: Env, a: Auth): Promise<Response> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM days WHERE user_id = ?").bind(a.userId),
    env.DB.prepare("DELETE FROM cases WHERE user_id = ?").bind(a.userId),
    env.DB.prepare("DELETE FROM prs WHERE user_id = ?").bind(a.userId),
    // Facts of PRs that no other person uploaded.
    env.DB.prepare("DELETE FROM pr_facts WHERE url NOT IN (SELECT url FROM prs WHERE user_id != ?)").bind(a.userId),
    env.DB.prepare("DELETE FROM tokens WHERE user_id = ?").bind(a.userId),
    env.DB.prepare("DELETE FROM logins WHERE user_id = ?").bind(a.userId),
    env.DB.prepare("DELETE FROM login_codes WHERE user_id = ?").bind(a.userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(a.userId),
  ]);
  return json({ deleted: true });
}

async function deleteToken(env: Env, a: Auth): Promise<Response> {
  await env.DB.prepare("DELETE FROM tokens WHERE hash = ?").bind(a.hash).run();
  return json({ revoked: true });
}

// ---------------------------------------------------------------- other GitHub accounts

// Step 1, on the linked host: a one-time code for the other account.
async function loginsStart(req: Request, env: Env, a: Auth): Promise<Response> {
  const body = await readJson(req);
  const login = String(body?.login ?? "");
  if (!LOGIN.test(login)) return err("login is not a valid GitHub login");
  if (login.toLowerCase() === a.login.toLowerCase()) return err(`${login} is the main account of this page`);
  const now = Date.now();
  await env.DB.prepare("DELETE FROM login_codes WHERE expires < ?").bind(now).run();
  const id = randomToken(16);
  const code = "tokstats-login-" + randomToken(24);
  await env.DB.prepare("INSERT INTO login_codes (id, code, user_id, login, expires) VALUES (?, ?, ?, ?, ?)")
    .bind(id, code, a.userId, login, now + LINK_TTL_MS)
    .run();
  return json({ id, code, file: LINK_FILE, login, expires_in: LINK_TTL_MS / 1000 });
}

// Step 2, on a computer where gh is signed in as the other account: a secret
// gist with the code proves the account. No host token is necessary.
async function loginsFinish(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const body = await readJson(req);
  const id = String(body?.id ?? "");
  const gistId = String(body?.gist_id ?? "");
  const lc = await env.DB.prepare("SELECT code, user_id, login, expires FROM login_codes WHERE id = ?")
    .bind(id)
    .first<{ code: string; user_id: number; login: string; expires: number }>();
  if (!lc || lc.expires < Date.now()) {
    return err("the code is not known or is too old; run `tokstats logins add` again");
  }
  await env.DB.prepare("DELETE FROM login_codes WHERE id = ?").bind(id).run();
  let gh: { id: number; login: string };
  try {
    gh = await checkGist(env, gistId, lc.login, lc.code, lc.expires - LINK_TTL_MS);
  } catch (e) {
    if (e instanceof LinkError) return err(e.message, 403);
    if (e instanceof GitHubBusy) return err(e.message, 503);
    throw e;
  }
  const own = await env.DB.prepare("SELECT id FROM users WHERE github_id = ?").bind(gh.id).first<{ id: number }>();
  if (own) {
    return err(
      own.id === lc.user_id
        ? `${gh.login} is the main account of this page`
        : `${gh.login} has its own page on tokstats.dev; run \`tokstats unlink --delete\` as ${gh.login} first`,
      409,
    );
  }
  const before = await env.DB.prepare("SELECT user_id FROM logins WHERE github_id = ?")
    .bind(gh.id)
    .first<{ user_id: number }>();
  await env.DB.prepare(
    "INSERT INTO logins (github_id, user_id, login, added) VALUES (?, ?, ?, ?) ON CONFLICT(github_id) DO UPDATE SET user_id = excluded.user_id, login = excluded.login, added = excluded.added",
  )
    .bind(gh.id, lc.user_id, gh.login, Date.now())
    .run();
  const owner = await env.DB.prepare("SELECT login FROM users WHERE id = ?").bind(lc.user_id).first<{ login: string }>();
  ctx.waitUntil(
    (async () => {
      await recomputeProfile(env, lc.user_id);
      if (before && before.user_id !== lc.user_id) await recomputeProfile(env, before.user_id);
    })(),
  );
  return json({ login: gh.login, owner: owner?.login ?? null, logins: await otherLogins(env, lc.user_id) });
}

async function loginsRemove(env: Env, a: Auth, login: string, ctx: ExecutionContext): Promise<Response> {
  const r = await env.DB.prepare("DELETE FROM logins WHERE user_id = ? AND login = ?").bind(a.userId, login).run();
  if (!r.meta.changes) return err(`${login} is not an account of this page`, 404);
  ctx.waitUntil(recomputeProfile(env, a.userId));
  return json({ removed: login, logins: await otherLogins(env, a.userId) });
}

// The server's own PR checks, for the local report of the CLI: the server can
// read private repositories of the accounts that installed the GitHub App.
async function listPrs(env: Env, a: Auth): Promise<Response> {
  const r = await env.DB.prepare(
    "SELECT p.url AS url, p.state AS state, p.merged AS merged, p.author AS author, p.merged_at AS merged_at, f.additions AS additions, f.deletions AS deletions, f.files AS files, f.layers AS layers, f.reviews AS reviews, f.changes_requested AS changes_requested, f.reviewers AS reviewers, f.hours_to_merge AS hours_to_merge, f.merged_by_other AS merged_by_other FROM prs p LEFT JOIN pr_facts f ON f.url = p.url AND f.readable = 1 WHERE p.user_id = ? AND p.state IS NOT NULL ORDER BY p.url",
  )
    .bind(a.userId)
    .all<Record<string, any>>();
  return json({
    prs: r.results.map((p) => {
      const facts =
        p.files === null
          ? null
          : {
              additions: p.additions,
              deletions: p.deletions,
              files: p.files,
              layers: JSON.parse(p.layers ?? "[]"),
              reviews: p.reviews,
              changes_requested: p.changes_requested,
              reviewers: p.reviewers,
              hours_to_merge: p.hours_to_merge,
              merged_by_other: p.merged_by_other === null ? null : !!p.merged_by_other,
            };
      return { url: p.url, state: p.state, merged: !!p.merged, author: p.author, merged_at: p.merged_at, facts };
    }),
  });
}

// ---------------------------------------------------------------- GitHub App

// GitHub sends the browser here after an install or a change of the App.
// Check the PRs of that account again, now with the App token.
async function appInstalled(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const link = installUrl(env);
  if (url.searchParams.get("setup_action") === "request") return html(appPage("requested", null, link));
  const id = Number(url.searchParams.get("installation_id") ?? "");
  if (!Number.isSafeInteger(id) || id <= 0 || !appConfigured(env)) return html(appPage("unknown", null, link), 404);
  const account = await installationAccount(env, id);
  if (!account) return html(appPage("unknown", null, link), 404);
  forgetInstallations();
  const prefix = `https://github.com/${account}/`;
  await env.DB.prepare("UPDATE prs SET checked = 0 WHERE state = 'UNKNOWN' AND lower(substr(url, 1, ?)) = lower(?)")
    .bind(prefix.length, prefix)
    .run();
  ctx.waitUntil(checkAndRecompute(env, 2000));
  return html(appPage("installed", account, link));
}

async function checkAndRecompute(env: Env, limit: number): Promise<void> {
  const changed = await verifyPrs(env, limit);
  for (const id of await updateFacts(env, 600)) changed.add(id);
  for (const id of changed) await recomputeProfile(env, id);
}

// ---------------------------------------------------------------- teams

const SLACK_PREFIX = "https://hooks.slack.com/services/";

async function secretKey(env: Env): Promise<CryptoKey> {
  if (!env.SECRETS_KEY) throw new Error("SECRETS_KEY is not set");
  const raw = Uint8Array.from(atob(env.SECRETS_KEY), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (t: string) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));

async function seal(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await secretKey(env), new TextEncoder().encode(text));
  return `v1:${b64(iv)}:${b64(new Uint8Array(ct))}`;
}

async function unseal(env: Env, sealed: string): Promise<string> {
  const [v, iv, ct] = sealed.split(":");
  if (v !== "v1") throw new Error("unknown secret format");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await secretKey(env), unb64(ct));
  return new TextDecoder().decode(pt);
}

function checkWebhook(env: Env, url: unknown): string {
  const prefix = env.SLACK_WEBHOOK_PREFIX || SLACK_PREFIX;
  if (typeof url !== "string" || !url.startsWith(prefix) || url.length > 300 || !/^[\w/.:-]+$/.test(url)) {
    throw new BadRow(`slack_webhook must be a Slack incoming webhook URL (${SLACK_PREFIX}...)`);
  }
  return url;
}

interface TeamRow {
  org: string;
  login: string;
  admin_login: string;
  webhook: string;
  channel: string | null;
  settings: string;
  last_post_week: string | null;
  last_error: string | null;
  screen_hash: string | null; // sha256 of the key of the screen link
  live: string | null; // JSON TeamLive: the open PRs at the last update
  created: number;
  updated: number;
}

class Forbidden extends Error {}
class SlackError extends Error {}

// The person must be an admin of the organization with the main login or one
// of the other logins (`tokstats logins`).
async function teamAdmin(env: Env, a: Auth, org: string): Promise<string> {
  if (!LOGIN.test(org)) throw new BadRow("the organization name is not valid");
  const logins = [a.login, ...(await otherLogins(env, a.userId))];
  for (const login of logins) {
    if ((await orgRole(env, org, login)) === "admin") return login;
  }
  throw new Forbidden(`${logins.join(" or ")} is not an admin of ${org} on GitHub`);
}

async function teamRow(env: Env, org: string): Promise<TeamRow | null> {
  return env.DB.prepare("SELECT * FROM teams WHERE org = ?").bind(org.toLowerCase()).first<TeamRow>();
}

function teamInfo(t: TeamRow) {
  return {
    org: t.login,
    admin: t.admin_login,
    channel: t.channel,
    webhook: t.webhook ? "set" : "none",
    settings: storedSettings(t.settings),
    last_post_week: t.last_post_week,
    last_error: t.last_error,
    screen: !!t.screen_hash,
  };
}

async function putTeam(req: Request, env: Env, a: Auth, org: string): Promise<Response> {
  const admin = await teamAdmin(env, a, org);
  const body = await readJson(req);
  const old = await teamRow(env, org);
  // No webhook: a team with the screen only. null removes the webhook.
  const webhook = body?.slack_webhook
    ? await seal(env, checkWebhook(env, body.slack_webhook))
    : body?.slack_webhook === null ? "" : (old?.webhook ?? "");
  const channel = body?.channel === undefined ? (old?.channel ?? null) : String(body.channel ?? "").slice(0, 80) || null;
  const settings = checkSettings(body?.settings ?? {}, old ? storedSettings(old.settings) : DEFAULT_SETTINGS);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO teams (org, login, admin_login, webhook, channel, settings, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org) DO UPDATE SET admin_login = excluded.admin_login, webhook = excluded.webhook, channel = excluded.channel,
       settings = excluded.settings, updated = excluded.updated`,
  )
    .bind(org.toLowerCase(), org, admin, webhook, channel, JSON.stringify(settings), now, now)
    .run();
  // Other settings give other numbers: compute the weeks again.
  if (old && old.settings !== JSON.stringify(settings)) await env.DB.prepare("DELETE FROM team_weeks WHERE org = ?").bind(org.toLowerCase()).run();
  return json(teamInfo((await teamRow(env, org))!));
}

async function getTeam(env: Env, a: Auth, org: string): Promise<Response> {
  await teamAdmin(env, a, org);
  const t = await teamRow(env, org);
  if (!t) return err(`${org} has no team setup; run \`tokstats team setup ${org}\``, 404);
  return json(teamInfo(t));
}

async function deleteTeam(env: Env, a: Auth, org: string): Promise<Response> {
  await teamAdmin(env, a, org);
  await ensureDeploySchema(env);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM teams WHERE org = ?").bind(org.toLowerCase()),
    env.DB.prepare("DELETE FROM team_weeks WHERE org = ?").bind(org.toLowerCase()),
    env.DB.prepare("DELETE FROM team_repos WHERE org = ?").bind(org.toLowerCase()),
    env.DB.prepare("DELETE FROM team_deploys WHERE org = ?").bind(org.toLowerCase()),
    env.DB.prepare("DELETE FROM team_deploy_state WHERE org = ?").bind(org.toLowerCase()),
  ]);
  return json({ deleted: true });
}

async function storedWeek(env: Env, org: string, week: string): Promise<TeamWeek | null> {
  const r = await env.DB.prepare("SELECT data FROM team_weeks WHERE org = ? AND week = ?").bind(org, week).first<{ data: string }>();
  return r ? (JSON.parse(r.data) as TeamWeek) : null;
}

// The post for one full week: that week again from GitHub, the 4 weeks before
// it from the database, and the open PRs now. A week that is not in the
// database comes from GitHub, but at most `backfill` of them: one week takes
// up to 30 seconds for a large organization.
async function teamPost(env: Env, t: TeamRow, week: string, backfill: number): Promise<{ week: TeamWeek; parts: string[] }> {
  const s = storedSettings(t.settings);
  const token = await orgToken(env, t.login);
  const gql = (q: string, v: Record<string, unknown>) => graphql(env, token, q, v);
  const store = (w: TeamWeek) =>
    env.DB.prepare("INSERT OR REPLACE INTO team_weeks (org, week, data, computed) VALUES (?, ?, ?, ?)")
      .bind(t.org, w.week, JSON.stringify(w), Date.now())
      .run();
  const w = await computeWeek(gql, t.login, week, s);
  await store(w);
  const before: TeamWeek[] = [];
  for (let i = 1; i <= 4; i++) {
    const wk = addWeeks(week, -i);
    let x = await storedWeek(env, t.org, wk);
    if (!x && backfill > 0) {
      backfill -= 1;
      x = await computeWeek(gql, t.login, wk, s);
      await store(x);
    }
    if (x) before.push(x);
    else break;
  }
  const o = await openPrs(gql, t.login);
  const waiting = waitingList(o.prs, s, Date.now(), 5, o.stale);
  const deploys = await deployInfo(env, t.org).catch(() => undefined);
  return { week: w, parts: slackText(t.login, w, before, waiting, s, undefined, deploys) };
}

async function sendSlack(env: Env, t: TeamRow, parts: string[]): Promise<void> {
  if (!t.webhook) throw new SlackError(`${t.login} has no Slack webhook; run \`tokstats team setup ${t.login} --new-webhook\``);
  const res = await fetch(await unseal(env, t.webhook), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(slackPayload(parts)),
  });
  if (!res.ok) {
    const why = (await res.text()).slice(0, 100);
    throw new SlackError(`Slack answered ${res.status} (${why}); run \`tokstats team setup ${t.login}\` with a new webhook`);
  }
}

async function teamPreview(env: Env, a: Auth, org: string, send: boolean): Promise<Response> {
  await teamAdmin(env, a, org);
  const t = await teamRow(env, org);
  if (!t) return err(`${org} has no team setup; run \`tokstats team setup ${org}\``, 404);
  const week = addWeeks(weekOf(Date.now()), -1);
  const p = await teamPost(env, t, week, 1);
  if (send) {
    await sendSlack(env, t, p.parts);
    await env.DB.prepare("UPDATE teams SET last_post_week = ?, last_error = NULL WHERE org = ?").bind(week, t.org).run();
  }
  return json({ org: t.login, week, sent: send, text: p.parts.join("\n\n"), data: p.week });
}

// The current week so far and the open PRs, for the screen. `backfill`: how
// many of the 8 earlier weeks to read from GitHub when they are missing.
async function refreshLive(env: Env, t: TeamRow, backfill: number, now = Date.now()): Promise<void> {
  const s = storedSettings(t.settings);
  const token = await orgToken(env, t.login);
  const gql = (q: string, v: Record<string, unknown>) => graphql(env, token, q, v);
  const store = (w: TeamWeek) =>
    env.DB.prepare("INSERT OR REPLACE INTO team_weeks (org, week, data, computed) VALUES (?, ?, ?, ?)")
      .bind(t.org, w.week, JSON.stringify(w), Date.now())
      .run();
  const week = weekOf(now);
  await store(await computeWeek(gql, t.login, week, s));
  const o = await openPrs(gql, t.login, now);
  const open = waitingList(o.prs, s, now, 10, o.stale);
  const live: TeamLive = { computed: now, waiting: open.list, total: open.total, stale: open.stale };
  await env.DB.prepare("UPDATE teams SET live = ? WHERE org = ?").bind(JSON.stringify(live), t.org).run();
  for (let i = 1; i <= 8 && backfill > 0; i++) {
    const wk = addWeeks(week, -i);
    const stored = await storedWeek(env, t.org, wk);
    if (stored && !oldWeek(stored)) continue;
    backfill -= 1;
    await store(await computeWeek(gql, t.login, wk, s));
  }
}

// Compute weeks again (after a settings change, or a new field in the week
// data): weeks `from` to `from + 2` back from the current week (0 = this
// week, which also updates the open PRs). One request reads at most 2 weeks,
// so that it stays under the subrequest limit of one Worker request; the CLI
// sends the next request with `next`.
const REFRESH_STEP = 2;

async function teamRefresh(req: Request, env: Env, a: Auth, org: string): Promise<Response> {
  await teamAdmin(env, a, org);
  const t = await teamRow(env, org);
  if (!t) return err(`${org} has no team setup; run \`tokstats team setup ${org}\``, 404);
  const body = await readJson(req).catch(() => ({}));
  const n = Math.min(9, Math.max(1, Number.isInteger(body?.weeks) ? body.weeks : 9));
  const from = Math.min(n - 1, Math.max(0, Number.isInteger(body?.from) ? body.from : 0));
  const s = storedSettings(t.settings);
  const token = await orgToken(env, t.login);
  const gql = (q: string, v: Record<string, unknown>) => graphql(env, token, q, v);
  const now = Date.now();
  const current = weekOf(now);
  if (from === 0) {
    const o = await openPrs(gql, t.login, now);
    const open = waitingList(o.prs, s, now, 10, o.stale);
    const live: TeamLive = { computed: now, waiting: open.list, total: open.total, stale: open.stale };
    await env.DB.prepare("UPDATE teams SET live = ? WHERE org = ?").bind(JSON.stringify(live), t.org).run();
  }
  const done: string[] = [];
  for (let i = from; i < Math.min(n, from + REFRESH_STEP); i++) {
    const w = await computeWeek(gql, t.login, addWeeks(current, -i), s);
    await env.DB.prepare("INSERT OR REPLACE INTO team_weeks (org, week, data, computed) VALUES (?, ?, ?, ?)")
      .bind(t.org, w.week, JSON.stringify(w), Date.now())
      .run();
    done.push(w.week);
  }
  const next = from + REFRESH_STEP < n ? from + REFRESH_STEP : null;
  return json({ org: t.login, weeks: done, next });
}

// Make a new secret link for the screen (the old one stops), or stop it.
async function teamScreen(req: Request, env: Env, a: Auth, org: string, origin: string): Promise<Response> {
  await teamAdmin(env, a, org);
  const t = await teamRow(env, org);
  if (!t) return err(`${org} has no team setup; run \`tokstats team setup ${org}\``, 404);
  const body = await readJson(req).catch(() => ({}));
  if (body?.off) {
    await env.DB.prepare("UPDATE teams SET screen_hash = NULL WHERE org = ?").bind(t.org).run();
    return json({ screen: false });
  }
  const key = randomToken(24);
  await env.DB.prepare("UPDATE teams SET screen_hash = ? WHERE org = ?").bind(await sha256(key), t.org).run();
  await refreshLive(env, t, 1);
  return json({ screen: true, url: `${origin}/t/${encodeURIComponent(t.login)}/${key}` });
}

function pageResponse(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      "Referrer-Policy": "no-referrer",
      ...extra,
    },
  });
}

async function renderTeam(env: Env, t: TeamRow, viewer: string | null): Promise<Response> {
  const rows = await env.DB.prepare("SELECT data FROM team_weeks WHERE org = ? ORDER BY week DESC LIMIT 9").bind(t.org).all<{ data: string }>();
  const weeks = rows.results.map((r) => JSON.parse(r.data) as TeamWeek);
  const current = weekOf(Date.now());
  const now = weeks.find((w) => w.week === current) ?? null;
  const deploys = await deployInfo(env, t.org);
  return pageResponse(teamScreenPage(t.login, storedSettings(t.settings), now, weeks, t.live ? (JSON.parse(t.live) as TeamLive) : null, viewer, deploys));
}

// The secret link for an office screen: no sign-in.
async function screenPage(env: Env, org: string, key: string): Promise<Response> {
  const t = LOGIN.test(org) && /^[\w-]{20,64}$/.test(key) ? await teamRow(env, org) : null;
  if (!t || !t.screen_hash || t.screen_hash !== (await sha256(key))) return html(notFoundPage(), 404);
  return renderTeam(env, t, null);
}

// ---------------------------------------------------------------- sign in with GitHub (team pages)

const SESSION_COOKIE = "ts_session";
const STATE_COOKIE = "ts_state";
const SESSION_MS = 30 * 24 * 3600_000;
const NEXT = /^\/(t\/[A-Za-z0-9-]{1,39})?$/;

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

function setCookie(name: string, value: string, maxAge: number, path = "/"): string {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function redirect(to: string, cookies: string[] = []): Response {
  const h = new Headers({ Location: to, "Cache-Control": "no-store" });
  for (const c of cookies) h.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers: h });
}

async function viewer(req: Request, env: Env): Promise<{ login: string } | null> {
  const token = cookie(req, SESSION_COOKIE);
  if (!token || !/^[\w-]{20,100}$/.test(token)) return null;
  const s = await env.DB.prepare("SELECT login, expires FROM sessions WHERE hash = ?").bind(await sha256(token)).first<{ login: string; expires: number }>();
  return s && s.expires > Date.now() ? { login: s.login } : null;
}

// Members of an organization, kept for 10 minutes in the isolate.
const memberCache = new Map<string, { ok: boolean; at: number }>();

async function isMember(env: Env, org: string, login: string): Promise<boolean> {
  const k = `${org.toLowerCase()}:${login.toLowerCase()}`;
  const c = memberCache.get(k);
  if (c && Date.now() - c.at < 10 * 60_000) return c.ok;
  const ok = (await orgRole(env, org, login)) !== null;
  memberCache.set(k, { ok, at: Date.now() });
  return ok;
}

// /t/ORG: the team page for the members of the organization on GitHub.
// `self`: the path of the page (/ when the Worker has one team, see TEAM_HOME).
async function teamPage(req: Request, env: Env, org: string, self?: string): Promise<Response> {
  const t = LOGIN.test(org) ? await teamRow(env, org) : null;
  if (!t) return html(notFoundPage(), 404);
  const v = await viewer(req, env);
  if (!v) return redirect(`/auth/github?next=${encodeURIComponent(self ?? `/t/${t.login}`)}`);
  try {
    if (!(await isMember(env, t.login, v.login))) {
      return pageResponse(teamNoAccessPage(t.login, v.login, `${v.login} is not a member of ${t.login} on GitHub.`), 403);
    }
  } catch (e) {
    if (e instanceof NoAccess) return pageResponse(teamNoAccessPage(t.login, v.login, e.message, { installUrl: installUrl(env) }), 403);
    throw e;
  }
  return renderTeam(env, t, v.login);
}

async function authStart(url: URL, env: Env): Promise<Response> {
  if (!oauthConfigured(env)) return err("sign-in with GitHub is not configured", 503);
  const next = url.searchParams.get("next") ?? "";
  const state = randomToken(18);
  const value = `${state}.${NEXT.test(next) ? encodeURIComponent(next) : ""}`;
  return redirect(oauthUrl(env, `${url.origin}/auth/github/callback`, state), [setCookie(STATE_COOKIE, value, 600, "/auth")]);
}

async function authCallback(req: Request, url: URL, env: Env): Promise<Response> {
  const saved = cookie(req, STATE_COOKIE) ?? "";
  const [state, nextEnc] = saved.split(".");
  const code = url.searchParams.get("code") ?? "";
  if (!state || state !== url.searchParams.get("state") || !code) return err("the sign-in is not valid or is too old; try again", 400);
  let user: { id: number; login: string };
  try {
    user = await oauthUser(env, code, `${url.origin}/auth/github/callback`);
  } catch (e) {
    if (e instanceof LinkError) return err(e.message, 403);
    throw e;
  }
  const token = randomToken(32);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires < ?").bind(now),
    env.DB.prepare("INSERT INTO sessions (hash, github_id, login, created, expires) VALUES (?, ?, ?, ?, ?)").bind(await sha256(token), user.id, user.login, now, now + SESSION_MS),
  ]);
  const next = decodeURIComponent(nextEnc ?? "");
  return redirect(NEXT.test(next) ? next : "/", [setCookie(SESSION_COOKIE, token, SESSION_MS / 1000), setCookie(STATE_COOKIE, "", 0, "/auth")]);
}

async function authLogout(req: Request, url: URL, env: Env): Promise<Response> {
  const token = cookie(req, SESSION_COOKIE);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE hash = ?").bind(await sha256(token)).run();
  const next = url.searchParams.get("next") ?? "";
  // A page, not a redirect to the team page: that would sign in again at once (see signedOutPage).
  return pageResponse(signedOutPage(NEXT.test(next) ? next : "/"), 200, { "Set-Cookie": setCookie(SESSION_COOKIE, "", 0) });
}

// ---------------------------------------------------------------- deployment frequency

// The tables of the deploy data. The Worker creates them itself, so that a
// deploy of a new version needs no manual schema step (also see schema.sql).
let deploySchemaReady = false;

async function ensureDeploySchema(env: Env): Promise<void> {
  if (deploySchemaReady) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS team_repos (org TEXT NOT NULL, repo TEXT NOT NULL, default_branch TEXT NOT NULL, pushed_at INTEGER, workflows TEXT, workflows_at INTEGER, runs_at INTEGER, PRIMARY KEY (org, repo))",
    ),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_deploys (org TEXT NOT NULL, repo TEXT NOT NULL, run_id INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (org, run_id))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS team_deploy_state (org TEXT PRIMARY KEY, status TEXT NOT NULL, repos_at INTEGER)"),
  ]);
  deploySchemaReady = true;
}

const DEPLOY_WEEKS = 9;
const ACTIVE_REPO_DAYS = 70;

// Read the prod deploys of a team, at most `budget` GitHub calls: the repo
// list (once a day), the workflows of a repo (once a day), and the new runs of
// its deploy workflows. The repos that the server read longest ago come first.
export async function scanDeploys(env: Env, t: TeamRow, budget: number, now = Date.now()): Promise<void> {
  await ensureDeploySchema(env);
  const s = storedSettings(t.settings);
  const token = await orgToken(env, t.login);
  let calls = 0;
  const setStatus = (status: string, reposAt?: number) =>
    env.DB.prepare(
      "INSERT INTO team_deploy_state (org, status, repos_at) VALUES (?, ?, ?) ON CONFLICT(org) DO UPDATE SET status = excluded.status, repos_at = COALESCE(excluded.repos_at, team_deploy_state.repos_at)",
    )
      .bind(t.org, status, reposAt ?? null)
      .run();
  const state = await env.DB.prepare("SELECT status, repos_at FROM team_deploy_state WHERE org = ?").bind(t.org).first<{ status: string; repos_at: number | null }>();
  if (!state?.repos_at || now - state.repos_at > 24 * 3600_000) {
    const keep: string[] = [];
    for (let page = 1; page <= 5 && calls < budget; page++) {
      const res = await restGet(env, token, `/installation/repositories?per_page=100&page=${page}`);
      calls += 1;
      if (!res.ok) throw new Error(`GitHub answered ${res.status} for the repositories`);
      const list = ((await res.json()) as { repositories: { full_name: string; default_branch: string; pushed_at: string | null; archived: boolean }[] }).repositories;
      for (const r of list) {
        if (r.archived || !r.pushed_at || now - Date.parse(r.pushed_at) > ACTIVE_REPO_DAYS * 24 * 3600_000) continue;
        keep.push(r.full_name);
        await env.DB.prepare(
          "INSERT INTO team_repos (org, repo, default_branch, pushed_at) VALUES (?, ?, ?, ?) ON CONFLICT(org, repo) DO UPDATE SET default_branch = excluded.default_branch, pushed_at = excluded.pushed_at",
        )
          .bind(t.org, r.full_name, r.default_branch || "main", Date.parse(r.pushed_at))
          .run();
      }
      if (list.length < 100) {
        await setStatus(state?.status === "no_access" ? "pending" : (state?.status ?? "pending"), now);
        break;
      }
    }
  }
  const repos = await env.DB.prepare("SELECT repo, default_branch, workflows, workflows_at, runs_at FROM team_repos WHERE org = ? ORDER BY COALESCE(runs_at, 0) ASC")
    .bind(t.org)
    .all<{ repo: string; default_branch: string; workflows: string | null; workflows_at: number | null; runs_at: number | null }>();
  for (const r of repos.results) {
    if (calls >= budget) break;
    let wfs: GhWorkflow[] = r.workflows ? JSON.parse(r.workflows) : [];
    if (!r.workflows_at || now - r.workflows_at > 24 * 3600_000) {
      const res = await restGet(env, token, `/repos/${r.repo}/actions/workflows?per_page=100`);
      calls += 1;
      if (res.status === 403) {
        await setStatus("no_access");
        return;
      }
      wfs = res.ok ? deployWorkflows(((await res.json()) as { workflows: GhWorkflow[] }).workflows ?? [], s) : [];
      await env.DB.prepare("UPDATE team_repos SET workflows = ?, workflows_at = ? WHERE org = ? AND repo = ?").bind(JSON.stringify(wfs), now, t.org, r.repo).run();
    }
    const since = new Date(r.runs_at ? r.runs_at - 2 * 3600_000 : now - DEPLOY_WEEKS * 7 * 24 * 3600_000).toISOString().slice(0, 10);
    let complete = true;
    for (const wf of wfs) {
      for (let page = 1; page <= 5; page++) {
        if (calls >= budget) {
          complete = false;
          break;
        }
        const res = await restGet(env, token, `/repos/${r.repo}/actions/workflows/${wf.id}/runs?status=success&created=%3E%3D${since}&per_page=100&page=${page}`);
        calls += 1;
        if (res.status === 403) {
          await setStatus("no_access");
          return;
        }
        if (!res.ok) break;
        const runs = ((await res.json()) as { workflow_runs: GhRun[] }).workflow_runs ?? [];
        for (const run of runs) {
          if (!isProdRun(run, r.default_branch)) continue;
          await env.DB.prepare("INSERT OR IGNORE INTO team_deploys (org, repo, run_id, at) VALUES (?, ?, ?, ?)")
            .bind(t.org, r.repo, run.id, Date.parse(run.created_at))
            .run();
        }
        if (runs.length < 100) break;
      }
      if (!complete) break;
    }
    if (complete) await env.DB.prepare("UPDATE team_repos SET runs_at = ? WHERE org = ? AND repo = ?").bind(now, t.org, r.repo).run();
  }
  await setStatus("ok");
}

// The prod deploys of the last weeks, for the page and the post.
async function deployInfo(env: Env, org: string, now = Date.now()): Promise<DeployInfo> {
  await ensureDeploySchema(env);
  const state = await env.DB.prepare("SELECT status FROM team_deploy_state WHERE org = ?").bind(org.toLowerCase()).first<{ status: string }>();
  const since = Date.parse(addWeeks(weekOf(now), -(DEPLOY_WEEKS - 1)) + "T00:00:00Z");
  const rows = await env.DB.prepare("SELECT repo, at FROM team_deploys WHERE org = ? AND at >= ?").bind(org.toLowerCase(), since).all<{ repo: string; at: number }>();
  const c = await env.DB.prepare(
    "SELECT COUNT(*) AS total, SUM(CASE WHEN runs_at IS NOT NULL THEN 1 ELSE 0 END) AS scanned, SUM(CASE WHEN workflows IS NOT NULL AND workflows != '[]' THEN 1 ELSE 0 END) AS with_deploys FROM team_repos WHERE org = ?",
  )
    .bind(org.toLowerCase())
    .first<{ total: number; scanned: number | null; with_deploys: number | null }>();
  const status = state?.status === "no_access" ? "no_access" : c?.total && c.scanned === c.total ? "ok" : "pending";
  return {
    status,
    weeks: deploysByWeek(rows.results),
    repos_with_deploys: c?.with_deploys ?? 0,
    repos_scanned: c?.scanned ?? 0,
    repos_total: c?.total ?? 0,
  };
}

// Each hour: update the team pages (current week, open PRs, one missing earlier week).
export async function refreshScreens(env: Env, now = Date.now()): Promise<void> {
  const rows = await env.DB.prepare("SELECT * FROM teams").all<TeamRow>();
  for (const t of rows.results) {
    try {
      await refreshLive(env, t, 1, now);
    } catch (e) {
      console.error(`screen ${t.org}:`, e);
    }
    try {
      await scanDeploys(env, t, 15, now);
    } catch (e) {
      console.error(`deploys ${t.org}:`, e);
    }
  }
}

async function teamRoute(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Forbidden || e instanceof NoAccess) return err(e.message, 403);
    if (e instanceof BadSettings) return err(e.message);
    if (e instanceof GitHubBusy) return err(e.message, 503);
    if (e instanceof SlackError) return err(e.message, 502);
    throw e;
  }
}

// Each hour on Monday: post the last full week for the teams whose hour came.
export async function postTeams(env: Env, now = Date.now()): Promise<void> {
  const d = new Date(now);
  if (d.getUTCDay() !== 1) return;
  const week = addWeeks(weekOf(now), -1);
  const rows = await env.DB.prepare("SELECT * FROM teams WHERE webhook != '' AND (last_post_week IS NULL OR last_post_week < ?)").bind(week).all<TeamRow>();
  for (const t of rows.results) {
    if (d.getUTCHours() < (storedSettings(t.settings)).post_hour) continue;
    try {
      const p = await teamPost(env, t, week, 4);
      await sendSlack(env, t, p.parts);
      await env.DB.prepare("UPDATE teams SET last_post_week = ?, last_error = NULL WHERE org = ?").bind(week, t.org).run();
    } catch (e) {
      console.error(`team ${t.org}:`, e);
      await env.DB.prepare("UPDATE teams SET last_error = ? WHERE org = ?").bind(String((e as Error).message ?? e).slice(0, 300), t.org).run();
    }
  }
}

// ---------------------------------------------------------------- public pages

async function publicProfile(env: Env, login: string): Promise<Profile | null> {
  if (!LOGIN.test(login)) return null;
  const u = await env.DB.prepare("SELECT id, profile FROM users WHERE login = ? AND public = 1")
    .bind(login)
    .first<{ id: number; profile: string | null }>();
  if (!u) return null;
  return u.profile ? (JSON.parse(u.profile) as Profile) : await recomputeProfile(env, u.id);
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  // Always HTTPS: the sign-in cookies are Secure, and GitHub knows only the https callback.
  if (url.protocol === "http:" && env.HTTPS_ONLY !== "0" && (req.method === "GET" || req.method === "HEAD")) {
    url.protocol = "https:";
    return new Response(null, { status: 301, headers: { Location: url.toString(), "Cache-Control": "no-store" } });
  }
  const origin = url.origin;
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method;

  if (path.startsWith("/api/")) {
    if (method === "POST" && path === "/api/link/start") return linkStart(req, env);
    if (method === "POST" && path === "/api/link/finish") return linkFinish(req, env, origin);
    if (method === "POST" && path === "/api/logins/finish") return loginsFinish(req, env, ctx);
    const a = await auth(req, env);
    if (!a) return err("a valid host token is needed; run `tokstats link`", 401);
    if (method === "PUT" && path === "/api/days") return putDays(req, env, a, ctx);
    if (method === "GET" && path === "/api/me") return me(env, a, origin);
    if (method === "POST" && path === "/api/me/visibility") return setVisibility(req, env, a, origin);
    if (method === "DELETE" && path === "/api/me") return deleteMe(env, a);
    if (method === "DELETE" && path === "/api/token") return deleteToken(env, a);
    if (method === "GET" && path === "/api/prs") return listPrs(env, a);
    if (method === "GET" && path === "/api/cases") return getCases(env, a);
    if (method === "PUT" && path === "/api/cases") return putCases(req, env, a);
    if (method === "GET" && path === "/api/logins") return json({ logins: await otherLogins(env, a.userId) });
    if (method === "POST" && path === "/api/logins") return loginsStart(req, env, a);
    const lm = /^\/api\/logins\/([^/]+)$/.exec(path);
    if (method === "DELETE" && lm) return loginsRemove(env, a, decodeURIComponent(lm[1]), ctx);
    const tm = /^\/api\/teams\/([^/]+)(\/preview|\/post|\/screen|\/refresh)?$/.exec(path);
    if (tm) {
      const org = decodeURIComponent(tm[1]);
      return teamRoute(() => {
        if (!tm[2] && method === "GET") return getTeam(env, a, org);
        if (!tm[2] && method === "PUT") return putTeam(req, env, a, org);
        if (!tm[2] && method === "DELETE") return deleteTeam(env, a, org);
        if (tm[2] === "/screen" && method === "POST") return teamScreen(req, env, a, org, origin);
        if (tm[2] === "/refresh" && method === "POST") return teamRefresh(req, env, a, org);
        if (tm[2] && method === "POST") return teamPreview(env, a, org, tm[2] === "/post");
        return Promise.resolve(err("method not allowed", 405));
      });
    }
    return err("not found", 404);
  }

  if (method !== "GET" && method !== "HEAD") return err("method not allowed", 405);
  const home = teamHome(env.TEAM_HOME, path);
  if (home === "page") return teamPage(req, env, env.TEAM_HOME!, "/");
  if (home === "redirect") return redirect("/");
  if (path === "/") return html(homePage(installUrl(env)));
  if (path === "/github/installed") return appInstalled(url, env, ctx);
  if (path === "/privacy") return html(privacyPage());
  const sm = /^\/t\/([^/]+)\/([^/]+)$/.exec(path);
  if (sm) return screenPage(env, decodeURIComponent(sm[1]), sm[2]);
  const tp = /^\/t\/([^/]+)$/.exec(path);
  if (tp) return teamPage(req, env, decodeURIComponent(tp[1]));
  if (path === "/auth/github") return authStart(url, env);
  if (path === "/auth/github/callback") return authCallback(req, url, env);
  if (path === "/auth/logout") return authLogout(req, url, env);
  if (path === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { headers: { "Content-Type": "text/plain" } });

  const m = /^\/u\/([^/]+?)(\.json|\/card\.svg)?$/.exec(path);
  if (m) {
    const p = await publicProfile(env, decodeURIComponent(m[1]));
    if (!p) return m[2] ? err("not found", 404) : html(notFoundPage(), 404);
    if (m[2] === ".json") return json(p, 200, { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" });
    if (m[2] === "/card.svg") {
      const theme = url.searchParams.get("theme");
      const t = theme === "light" || theme === "dark" ? theme : "auto";
      return new Response(renderCard(p, t), {
        headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "public, max-age=3600" },
      });
    }
    return html(profilePage(p, origin));
  }
  return html(notFoundPage(), 404);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      if (e instanceof BadRow) return err(e.message);
      console.error(e);
      return err("server error", 500);
    }
  },

  // Each hour: the Monday team posts, then check new and open PRs and update
  // the profiles with changes.
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    try {
      await postTeams(env);
    } catch (e) {
      console.error("team posts:", e);
    }
    try {
      await refreshScreens(env);
    } catch (e) {
      console.error("team screens:", e);
    }
    await checkAndRecompute(env, 2000);
  },
};

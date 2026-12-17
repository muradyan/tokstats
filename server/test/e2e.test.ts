// End-to-end: run the Worker with `wrangler dev` and a local D1 database,
// against a fake GitHub API on a local port.

import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { AddressInfo } from "node:net";
import { createServer, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const WRANGLER = join(__dirname, "..", "node_modules", ".bin", "wrangler");
let gh: Server;
let worker: ChildProcess;
let base = "";
let dir = "";
const gists: Record<string, any> = {};
const prs: Record<string, any> = {
  "dev/shop#7": {
    state: "MERGED", merged: true, mergedAt: "2026-11-20T11:00:00Z", author: { login: "dev" }, title: "Orders: split the checkout into steps",
    createdAt: "2026-11-19T11:00:00Z", mergedBy: { login: "rev1" }, additions: 5120, deletions: 40, changedFiles: 4,
    files: { nodes: [
      { path: "db/migrations/0042_orders.sql", additions: 30, deletions: 0 },
      { path: "src/api/orders.py", additions: 70, deletions: 30 },
      { path: "tests/test_orders.py", additions: 20, deletions: 10 },
      { path: "package-lock.json", additions: 5000, deletions: 0 },
    ] },
    reviews: { nodes: [
      { state: "CHANGES_REQUESTED", author: { login: "rev1" } },
      { state: "APPROVED", author: { login: "rev1" } },
      { state: "COMMENTED", author: { login: "dev" } },
    ] },
  },
  "dev/shop#8": { state: "OPEN", merged: false, mergedAt: null, author: { login: "dev" } },
  "acme/app#3": { state: "MERGED", merged: true, mergedAt: "2026-11-20T13:00:00Z", author: { login: "dev-work" } },
};
const githubIds: Record<string, number> = { dev: 42, mallory: 99, "dev-work": 77 };

function gist(id: string, owner: string, file: string, code: string): void {
  gists[id] = {
    owner: { id: githubIds[owner], login: owner },
    files: { [file]: { content: code + "\n" } },
    created_at: new Date().toISOString(),
  };
}
// A private repository: only the App token of the installation on "x" can read it.
const privatePrs: Record<string, any> = {
  "x/y#1": { state: "MERGED", merged: true, mergedAt: "2026-11-20T12:00:00Z", author: { login: "dev" }, title: "Secret project title" },
};
const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const appPem = appKey.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const installs: { id: number; account: { login: string } }[] = [];
// Teams: the members of the organizations, the PRs of the org "acme" and the Slack posts.
const members: Record<string, Record<string, string>> = { acme: { dev: "member" }, beta: { dev: "member" } };
const DAY = 24 * 3600_000;
const now0 = Date.now();
const lastWeek = new Date(Date.UTC(new Date(now0).getUTCFullYear(), new Date(now0).getUTCMonth(), new Date(now0).getUTCDate()) - ((new Date(now0).getUTCDay() + 6) % 7) * DAY - 7 * DAY)
  .toISOString().slice(0, 10);
const at = (h: number) => new Date(Date.parse(lastWeek + "T00:00:00Z") + DAY + h * 3600_000).toISOString();
const teamPr = (n: number, author: string, extra: any = {}) => ({
  number: n, url: `https://github.com/acme/api/pull/${n}`, repository: { nameWithOwner: "acme/api" }, author: { login: author, __typename: "User" },
  createdAt: at(1), mergedAt: at(2), additions: 10, deletions: 2, changedFiles: 1,
  files: { nodes: [{ path: "src/a.py", additions: 10, deletions: 2 }] }, reviews: { nodes: [] }, comments: { nodes: [] }, ...extra,
});
const acmeMerged = [
  teamPr(1, "dev", { comments: { nodes: [{ author: { login: "dev" }, createdAt: at(1.5), body: "## AI review (independent agent)" }] } }),
  teamPr(2, "dev", { files: { nodes: [{ path: "db/migrations/1.sql", additions: 10, deletions: 2 }] },
    reviews: { nodes: [{ author: { login: "rev1", __typename: "User" }, state: "CHANGES_REQUESTED", submittedAt: at(1.2), body: "", comments: { totalCount: 1 } }] } }),
  teamPr(3, "rev1", { createdAt: at(2), mergedAt: at(2.05) }),
];
const acmeOpen = [teamPr(9, "rev1", { mergedAt: null, createdAt: new Date(now0 - 3 * DAY).toISOString(), reviewRequests: { nodes: [{ requestedReviewer: { login: "dev" } }] } })];
const slackPosts: any[] = [];

// The fake GitHub accepts an App call only with a JWT that the App key signed.
function validJwt(auth: string | undefined): boolean {
  const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth ?? "");
  if (!m) return false;
  const v = createVerify("RSA-SHA256");
  v.update(`${m[1]}.${m[2]}`);
  const claims = JSON.parse(Buffer.from(m[2], "base64url").toString());
  return v.verify(appKey.publicKey, Buffer.from(m[3], "base64url")) && claims.iss === "123";
}

let ghPort0 = 0;
const slackUrl = (name: string) => `http://127.0.0.1:${ghPort0}/slack/${name}`;

function startGitHub(): Promise<number> {
  gh = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      const m = /^\/gists\/(\w+)$/.exec(req.url ?? "");
      if (m) {
        if (!gists[m[1]]) return res.writeHead(404).end("{}");
        return res.end(JSON.stringify(gists[m[1]]));
      }
      if (req.url?.startsWith("/app/")) {
        if (!validJwt(req.headers.authorization)) return res.writeHead(401).end("{}");
        if (req.url.startsWith("/app/installations?")) return res.end(JSON.stringify(installs));
        const t = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(req.url);
        const inst = installs.find((i) => String(i.id) === t?.[1]);
        if (!inst) return res.writeHead(404).end("{}");
        if (t![2]) return res.writeHead(201).end(JSON.stringify({ token: `inst-${inst.id}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }));
        return res.end(JSON.stringify(inst));
      }
      const om = /^\/orgs\/([^/]+)\/memberships\/([^/]+)$/.exec(req.url ?? "");
      if (om) {
        const inst = installs.find((i) => i.account.login === om[1]);
        if (!inst || req.headers.authorization !== `Bearer inst-${inst.id}`) return res.writeHead(401).end("{}");
        if (om[1] === "beta-noperm") return res.writeHead(403).end("{}");
        const role = members[om[1]]?.[om[2]];
        return role ? res.end(JSON.stringify({ role, state: "active" })) : res.writeHead(404).end("{}");
      }
      if (req.url === "/login/oauth/access_token" && req.method === "POST") {
        const b = JSON.parse(body);
        if (b.client_id !== "Iv-test" || b.client_secret !== "oauth-secret") return res.end(JSON.stringify({ error: "incorrect_client_credentials" }));
        return res.end(JSON.stringify(b.code === "bad" ? { error: "bad_verification_code" } : { access_token: `user-${b.code}` }));
      }
      if (req.url === "/user") {
        const login = /^Bearer user-(\w+)$/.exec(req.headers.authorization ?? "")?.[1];
        return login ? res.end(JSON.stringify({ id: githubIds[login] ?? 1, login })) : res.writeHead(401).end("{}");
      }
      if (req.url?.startsWith("/slack/") && req.method === "POST") {
        if (req.url === "/slack/gone") return res.writeHead(404).end("no_service");
        slackPosts.push(JSON.parse(body));
        return res.end("ok");
      }
      // GitHub Actions of the org "acme": one repo with a deploy workflow.
      if (req.url?.startsWith("/installation/repositories") && req.headers.authorization === "Bearer inst-6") {
        return res.end(JSON.stringify({ repositories: [{ full_name: "acme/api", default_branch: "main", pushed_at: new Date().toISOString(), archived: false }] }));
      }
      if (req.url?.startsWith("/repos/acme/api/actions/workflows?") && req.headers.authorization === "Bearer inst-6") {
        return res.end(JSON.stringify({ workflows: [
          { id: 1, name: "Deploy", path: ".github/workflows/deploy.yml", state: "active" },
          { id: 2, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
        ] }));
      }
      if (req.url?.startsWith("/repos/acme/api/actions/workflows/1/runs?") && req.headers.authorization === "Bearer inst-6") {
        return res.end(JSON.stringify({ workflow_runs: [
          { id: 11, head_branch: "main", event: "push", conclusion: "success", created_at: at(3) },
          { id: 12, head_branch: "dev", event: "push", conclusion: "success", created_at: at(3) },
          { id: 13, head_branch: "v1.2.0", event: "push", conclusion: "success", created_at: at(4) },
        ] }));
      }
      if (req.url === "/graphql" && JSON.parse(body).query.includes("search(")) {
        const { query, variables } = JSON.parse(body);
        if (req.headers.authorization !== "Bearer inst-6" || !String(variables.q).startsWith("org:acme ")) return res.end(JSON.stringify({ data: { search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }));
        if (String(variables.q).includes("created:<")) return res.end(JSON.stringify({ data: { search: { issueCount: 4 } } }));
        const nodes = query.includes("reviewRequests") ? acmeOpen : String(variables.q).includes(`merged:${lastWeek}..`) ? acmeMerged : [];
        return res.end(JSON.stringify({ data: { search: { issueCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }));
      }
      if (req.url === "/graphql") {
        const auth = req.headers.authorization ?? "";
        const q: string = JSON.parse(body).query;
        const data: Record<string, any> = {};
        for (const x of q.matchAll(/(p\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ (?:isPrivate )?pullRequest\(number: (\d+)\)/g)) {
          const key = `${x[2]}/${x[3]}#${x[4]}`;
          const inst = installs.find((i) => i.account.login === x[2]);
          const pr = prs[key] ?? (inst && auth === `Bearer inst-${inst.id}` ? privatePrs[key] : undefined);
          data[x[1]] = pr ? { isPrivate: !prs[key], pullRequest: pr } : null;
        }
        return res.end(JSON.stringify({ data }));
      }
      res.writeHead(404).end("{}");
    });
  });
  return new Promise((ok) => gh.listen(0, "127.0.0.1", () => ok((gh.address() as AddressInfo).port)));
}

async function waitFor(url: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.status) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("wrangler dev did not start");
}

beforeAll(async () => {
  const ghPort = await startGitHub();
  ghPort0 = ghPort;
  dir = mkdtempSync(join(tmpdir(), "tokstats-e2e-"));
  const cwd = join(__dirname, "..");
  execFileSync(WRANGLER, ["d1", "execute", "tokstats", "--local", "--persist-to", dir, "--file", "schema.sql"], {
    cwd,
    stdio: "ignore",
  });
  const port = 8700 + Math.floor(Math.random() * 200);
  worker = spawn(
    WRANGLER,
    [
      "dev", "--local", "--port", String(port), "--persist-to", dir, "--test-scheduled",
      "--var", `GITHUB_API:http://127.0.0.1:${ghPort}`, "--var", "GITHUB_TOKEN:test-token",
      "--var", "GITHUB_APP_ID:123", "--var", `GITHUB_APP_KEY:${appPem.replace(/\n/g, "")}`, "--var", "GITHUB_APP_SLUG:tokstats-test",
      "--var", `GITHUB_WEB:http://127.0.0.1:${ghPort}`, "--var", "GITHUB_APP_CLIENT_ID:Iv-test", "--var", "GITHUB_APP_CLIENT_SECRET:oauth-secret", "--var", "HTTPS_ONLY:0",
      "--var", `SLACK_WEBHOOK_PREFIX:http://127.0.0.1:${ghPort}/slack/`, "--var", `SECRETS_KEY:${Buffer.alloc(32, 7).toString("base64")}`,
    ],
    { cwd, stdio: "ignore" },
  );
  base = `http://127.0.0.1:${port}`;
  await waitFor(base + "/");
}, 90_000);

afterAll(() => {
  worker?.kill();
  gh?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function api(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const r = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: r.headers.get("Content-Type")?.includes("json") ? await r.json() : await r.text() };
}

async function link(login: string, owner: string, gistId: string): Promise<{ status: number; body: any }> {
  const start = await api("POST", "/api/link/start", { login, host: "laptop" });
  expect(start.status).toBe(200);
  gist(gistId, owner, start.body.file, start.body.code);
  return api("POST", "/api/link/finish", { id: start.body.id, gist_id: gistId });
}

const row = {
  host: "laptop",
  date: "2026-11-20",
  tokens: { "claude-opus-5-5": [10, 500, 1000, 100] },
  slots: btoa(String.fromCharCode(...new Uint8Array(36).fill(0).map((_, i) => (i === 12 ? 7 : 0)))),
  sessions: 1,
  prompts: 3,
  languages: { Python: 4 },
  prs: ["https://github.com/dev/shop/pull/7", "https://github.com/dev/shop/pull/8", "https://github.com/x/y/pull/1"],
};

describe("tokstats.dev", () => {
  let token = "";

  it("serves the home page", async () => {
    const r = await api("GET", "/");
    expect(r.status).toBe(200);
    expect(r.body).toContain("tokstats link");
  });

  it("refuses a gist of a different GitHub user", async () => {
    const r = await link("dev", "mallory", "aaaaaaaaaaaaaaaaaaaa01");
    expect(r.status).toBe(403);
  });

  it("links a host with a gist that proves the account", async () => {
    const r = await link("dev", "dev", "aaaaaaaaaaaaaaaaaaaa02");
    expect(r.status).toBe(200);
    expect(r.body.login).toBe("dev");
    expect(r.body.token).toMatch(/^tsk_/);
    token = r.body.token;
  });

  it("refuses an upload without a token, and a bad row", async () => {
    expect((await api("PUT", "/api/days", { days: [row] })).status).toBe(401);
    const bad = await api("PUT", "/api/days", { days: [{ ...row, date: "x" }] }, token);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("row 0");
  });

  it("stores days, checks PRs and keeps the page private until publish", async () => {
    const up = await api("PUT", "/api/days", { days: [row] }, token);
    expect(up.status).toBe(200);
    expect(up.body.written).toBe(1);
    // the same day again replaces the row
    expect((await api("PUT", "/api/days", { days: [row] }, token)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1000));
    expect((await api("GET", "/u/dev")).status).toBe(404);
    const me = await api("GET", "/api/me", undefined, token);
    expect(me.body.hosts).toHaveLength(1);
    expect(me.body.hosts[0].days).toBe(1);
    expect(me.body.prs.checked).toBe(3);
    expect(me.body.prs.merged).toBe(1);
    expect(me.body.prs.not_readable).toBe(1);
    expect(me.body.prs.not_readable_owners).toEqual(["x"]);
    expect(me.body.prs.install_url).toBe("https://github.com/apps/tokstats-test/installations/new");
  });

  it("shows the public page, card and JSON after publish", async () => {
    expect((await api("POST", "/api/me/visibility", { public: true }, token)).status).toBe(200);
    const page = await api("GET", "/u/dev");
    expect(page.status).toBe(200);
    expect(page.body).toContain("verified on GitHub");
    const j = await api("GET", "/u/dev.json");
    expect(j.body.outcomes.merged_prs_verified).toBe(1);
    expect(j.body.outcomes.prs_not_readable).toBe(1);
    expect(j.body.activity.daily_minutes["2026-11-20"]).toBe(15);
    const card = await fetch(base + "/u/dev/card.svg");
    expect(card.headers.get("Content-Type")).toContain("image/svg+xml");
    expect(await card.text()).toContain("merged PRs, verified");
  });

  it("checks open PRs again in the scheduled run", async () => {
    prs["dev/shop#8"] = { state: "MERGED", merged: true, mergedAt: "2026-11-21T09:00:00Z", author: { login: "dev" } };
    // An OPEN PR is checked again only after 24 hours, so the run changes nothing now.
    const r = await fetch(base + "/__scheduled?cron=17+*+*+*+*");
    expect(r.status).toBe(200);
    const j = await api("GET", "/u/dev.json");
    expect(j.body.outcomes.merged_prs_verified).toBe(1);
  });

  it("reads the facts of merged PRs for the owner only, without file paths", async () => {
    let p: any = null;
    for (let i = 0; i < 20; i++) {
      const r = await api("GET", "/api/prs", undefined, token);
      p = r.body.prs.find((x: any) => x.url.endsWith("/shop/pull/7"));
      if (p?.facts) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(p.facts).toEqual({
      additions: 120, deletions: 40, files: 3, layers: ["api", "database", "tests"],
      reviews: 2, changes_requested: 1, reviewers: 1, hours_to_merge: 24, merged_by_other: true,
    });
    const r = await api("GET", "/api/prs", undefined, token);
    expect(JSON.stringify(r.body)).not.toContain("migrations");
    const pub = await api("GET", "/u/dev.json");
    expect(JSON.stringify(pub.body)).not.toContain("migrations");
    expect(pub.body.work.prs_with_facts).toBe(1);
    expect(pub.body.work.cross_cutting).toBe(0); // api and database: 2 code layers
    expect(pub.body.work.lines).toEqual({ median: 160, p90: 160 });
    const page = await api("GET", "/u/dev");
    expect(page.body).toContain("How this person works");
    expect(page.body).toContain("Database and migrations");
    expect(page.body).not.toContain("Reviewed by");
    expect(pub.body.work.reviewed_by_other).toBeUndefined();
    expect(page.body).not.toContain("0042_orders");
    expect(page.body).toContain("merged from 2026-11-20 to 2026-11-20");
    expect(page.body).not.toContain("over 6 months"); // the data covers less than 6 months
  });

  it("reads private PRs after the owner installs the GitHub App", async () => {
    expect((await api("GET", "/github/installed?installation_id=5&setup_action=install")).status).toBe(404);
    installs.push({ id: 5, account: { login: "x" } });
    const page = await api("GET", "/github/installed?installation_id=5&setup_action=install");
    expect(page.status).toBe(200);
    expect(page.body).toContain("<b>x</b>");
    let j: any = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      j = (await api("GET", "/u/dev.json")).body;
      if (j.outcomes.merged_prs_verified === 2) break;
    }
    expect(j.outcomes.merged_prs_verified).toBe(2);
    expect(j.outcomes.prs_not_readable).toBe(0);
    expect(j.outcomes.merged_pr_repositories).toBe(2);
  });

  it("keeps case studies of merged PRs, and hides private ones", async () => {
    const story = {
      problem: "Checkout failed for large carts because one request did everything.",
      hard_part: "Moving the data without downtime, while old clients still called the old API.",
      result: "Checkout errors went from 2% to almost zero; the new steps are tested.",
    };
    const pub = "https://github.com/dev/shop/pull/7";
    const priv = "https://github.com/x/y/pull/1";
    // refused: an open PR, a short text, too many
    expect((await api("PUT", "/api/cases", { cases: [{ url: "https://github.com/dev/shop/pull/8", ...story }] }, token)).status).toBe(400);
    expect((await api("PUT", "/api/cases", { cases: [{ url: pub, ...story, result: "ok" }] }, token)).status).toBe(400);
    expect((await api("PUT", "/api/cases", { cases: Array(6).fill({ url: pub, ...story }) }, token)).status).toBe(400);
    const r = await api(
      "PUT",
      "/api/cases",
      { cases: [{ url: pub, ...story, effort: { minutes: 150, prompts: 12, tool_calls: 80, tests: 6, sessions: 1 } }, { url: priv, ...story }] },
      token,
    );
    expect(r.status).toBe(200);
    expect(r.body.cases[0]).toMatchObject({ public: true, title: "Orders: split the checkout into steps", repo: "dev/shop", lines: 160, files: 3 });
    expect(r.body.cases[1]).toMatchObject({ public: false, title: null, url: null, repo: null });
    const page = await api("GET", "/u/dev");
    expect(page.body).toContain("Case studies");
    expect(page.body).toContain("Orders: split the checkout into steps");
    expect(page.body).toContain("2.5 active hours");
    expect(page.body).toContain("a PR in a private repository");
    const all = page.body + JSON.stringify((await api("GET", "/u/dev.json")).body);
    expect(all).not.toContain("Secret project title");
    expect(all).not.toContain("x/y");
    expect((await api("GET", "/api/cases", undefined, token)).body.cases).toHaveLength(2);
    expect((await api("PUT", "/api/cases", { cases: [{ url: pub, ...story }] }, token)).status).toBe(200);
    expect((await api("GET", "/u/dev.json")).body.cases).toHaveLength(1);
  });

  it("adds another GitHub account of the person and counts its merged PRs", async () => {
    expect((await api("POST", "/api/logins", { login: "dev" }, token)).status).toBe(400);
    expect((await api("POST", "/api/logins", { login: "dev-work" })).status).toBe(401);
    // The gist of a different account does not prove dev-work.
    let start = await api("POST", "/api/logins", { login: "dev-work" }, token);
    expect(start.status).toBe(200);
    gist("bbbbbbbbbbbbbbbbbbbb01", "mallory", start.body.file, start.body.code);
    expect((await api("POST", "/api/logins/finish", { id: start.body.id, gist_id: "bbbbbbbbbbbbbbbbbbbb01" })).status).toBe(403);
    // One try for each code.
    gist("bbbbbbbbbbbbbbbbbbbb02", "dev-work", start.body.file, start.body.code);
    expect((await api("POST", "/api/logins/finish", { id: start.body.id, gist_id: "bbbbbbbbbbbbbbbbbbbb02" })).status).toBe(400);
    start = await api("POST", "/api/logins", { login: "dev-work" }, token);
    gist("bbbbbbbbbbbbbbbbbbbb03", "dev-work", start.body.file, start.body.code);
    const fin = await api("POST", "/api/logins/finish", { id: start.body.id, gist_id: "bbbbbbbbbbbbbbbbbbbb03" });
    expect(fin.status).toBe(200);
    expect(fin.body).toMatchObject({ login: "dev-work", owner: "dev", logins: ["dev-work"] });

    const up = await api("PUT", "/api/days", { days: [{ ...row, host: "work", prs: ["https://github.com/acme/app/pull/3"] }] }, token);
    expect(up.body.logins).toEqual(["dev-work"]);
    let me: any = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      me = (await api("GET", "/api/me", undefined, token)).body;
      if (me.prs.merged === 3) break;
    }
    expect(me.prs.merged).toBe(3);
    expect(me.logins).toEqual(["dev-work"]);
    const j = (await api("GET", "/u/dev.json")).body;
    expect(j.outcomes.merged_prs_verified).toBe(3);
    expect(JSON.stringify(j)).not.toContain("dev-work");
    expect((await api("GET", "/u/dev")).body).not.toContain("dev-work");

    const list = await api("GET", "/api/prs", undefined, token);
    expect(list.body.prs.find((p: any) => p.url === "https://github.com/acme/app/pull/3")).toMatchObject({
      state: "MERGED",
      merged: true,
      author: "dev-work",
    });
  });

  it("links a host of the other account to the same page", async () => {
    const r = await link("dev-work", "dev-work", "aaaaaaaaaaaaaaaaaaaa03");
    expect(r.status).toBe(200);
    expect(r.body.login).toBe("dev");
    const me = await api("GET", "/api/me", undefined, r.body.token);
    expect(me.body.login).toBe("dev");
    expect(me.body.tokens).toHaveLength(2);
  });

  it("refuses an account that has its own page, and removes another login", async () => {
    const start = await api("POST", "/api/logins", { login: "mallory" }, token);
    gist("bbbbbbbbbbbbbbbbbbbb04", "mallory", start.body.file, start.body.code);
    // mallory has no page: the first test refused the link. So the add works.
    expect((await api("POST", "/api/logins/finish", { id: start.body.id, gist_id: "bbbbbbbbbbbbbbbbbbbb04" })).status).toBe(200);
    expect((await api("DELETE", "/api/logins/mallory", undefined, token)).body.logins).toEqual(["dev-work"]);
    expect((await api("DELETE", "/api/logins/mallory", undefined, token)).status).toBe(404);

    const other = await link("mallory", "mallory", "aaaaaaaaaaaaaaaaaaaa04");
    expect(other.body.login).toBe("mallory");
    const again = await api("POST", "/api/logins", { login: "mallory" }, token);
    gist("bbbbbbbbbbbbbbbbbbbb05", "mallory", again.body.file, again.body.code);
    const refused = await api("POST", "/api/logins/finish", { id: again.body.id, gist_id: "bbbbbbbbbbbbbbbbbbbb05" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("own page");

    expect((await api("DELETE", "/api/logins/dev-work", undefined, token)).body.logins).toEqual([]);
    let me: any = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 300));
      me = (await api("GET", "/u/dev.json")).body;
      if (me.outcomes.merged_prs_verified === 2) break;
    }
    expect(me.outcomes.merged_prs_verified).toBe(2);
  });

  it("sets up a team for an org admin and posts the week to Slack", async () => {
    const hook = { slack_webhook: "http://127.0.0.1:1/x" };
    expect((await api("PUT", "/api/teams/acme", hook, token)).body.error).toContain("not installed on acme");
    installs.push({ id: 6, account: { login: "acme" } }, { id: 7, account: { login: "beta" } }, { id: 8, account: { login: "beta-noperm" } });
    expect((await api("GET", "/github/installed?installation_id=6&setup_action=install")).status).toBe(200);
    // dev is only a member of beta; an org without the members permission says so.
    const notAdmin = await api("PUT", "/api/teams/beta", hook, token);
    expect(notAdmin.status).toBe(403);
    expect(notAdmin.body.error).toContain("is not an admin of beta");
    expect((await api("PUT", "/api/teams/beta-noperm", hook, token)).body.error).toContain("Members: read");
    // A member is not enough; an admin is.
    expect((await api("PUT", "/api/teams/acme", hook, token)).body.error).toContain("dev is not an admin of acme");
    members.acme.dev = "admin";
    // A team without a webhook (the screen only) cannot post.
    expect((await api("PUT", "/api/teams/acme", {}, token)).body.webhook).toBe("none");
    const noHook = await api("POST", "/api/teams/acme/post", undefined, token);
    expect(noHook.status).toBe(502);
    expect(noHook.body.error).toContain("has no Slack webhook");
    expect((await api("PUT", "/api/teams/acme", { slack_webhook: "https://evil.example/x" }, token)).status).toBe(400);
    expect((await api("PUT", "/api/teams/acme", { slack_webhook: slackUrl("hook1"), settings: { post_hour: 30 } }, token)).status).toBe(400);
    const put = await api("PUT", "/api/teams/acme", { slack_webhook: slackUrl("hook1"), channel: "#tech", settings: { post_hour: 9 } }, token);
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ org: "acme", admin: "dev", channel: "#tech", webhook: "set" });
    expect(put.body.settings.post_hour).toBe(9);
    expect(JSON.stringify(put.body)).not.toContain("hook1");

    const pre = await api("POST", "/api/teams/acme/preview", undefined, token);
    expect(pre.status).toBe(200);
    expect(pre.body.week).toBe(lastWeek);
    expect(pre.body.text).toContain("*Merged:* 3 PRs");
    expect(pre.body.text).toContain("*Reviewed before the merge:* 67%");
    expect(pre.body.text).toContain("risky PRs (database, auth, infrastructure) with a human review: 1 of 1");
    expect(pre.body.text).toContain("merged in less than 10 minutes with no review: 1");
    expect(pre.body.text).toContain("• dev: *2*: 2 · 0");
    expect(pre.body.text).toContain("|api#9> 3 days, waits for dev");
    expect(pre.body.text).toContain("reviews that found something (changes requested or review comments): rev1 (1)");
    expect(slackPosts.length).toBe(0);

    const ref = await api("POST", "/api/teams/acme/refresh", { weeks: 5 }, token);
    expect(ref.status).toBe(200);
    expect(ref.body.weeks).toHaveLength(2); // 2 weeks for each request
    expect(ref.body.weeks).toContain(lastWeek);
    expect(ref.body.next).toBe(2);
    const ref2 = await api("POST", "/api/teams/acme/refresh", { weeks: 5, from: 4 }, token);
    expect(ref2.body).toMatchObject({ next: null });
    expect(ref2.body.weeks).toHaveLength(1);

    const post = await api("POST", "/api/teams/acme/post", undefined, token);
    expect(post.status).toBe(200);
    expect(slackPosts.length).toBe(1);
    expect(slackPosts[0].blocks[0].text.text).toContain("*Merged:* 3 PRs");
    expect((await api("GET", "/api/teams/acme", undefined, token)).body.last_post_week).toBe(lastWeek);

    // Deployment frequency: the hourly run reads the deploy workflows.
    expect((await fetch(base + "/__scheduled?cron=17+*+*+*+*")).status).toBe(200);
    const pre2 = await api("POST", "/api/teams/acme/preview", undefined, token);
    expect(pre2.body.text).toContain("*Prod deploys:* 2");

    // The screen: a secret link that only the newest key opens.
    const sc = await api("POST", "/api/teams/acme/screen", undefined, token);
    expect(sc.status).toBe(200);
    // wrangler dev gives the origin of the route (tokstats.dev): ask the local Worker.
    const local = (u: string) => base + new URL(u).pathname;
    expect(sc.body.url).toMatch(/\/t\/acme\/[\w-]{30,}$/);
    const page = await fetch(local(sc.body.url));
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    const text = await page.text();
    expect(text).toContain("acme · PRs");
    expect(text).toContain("Prod deploys per week");
    expect(text).toContain("2 prod deploys in 1 repos");
    expect(text).toContain("api#9");
    expect(text).toContain("4 open PRs are older than 30 days");
    expect((await fetch(local(sc.body.url) + "x")).status).toBe(404);
    const sc2 = await api("POST", "/api/teams/acme/screen", undefined, token);
    expect((await fetch(local(sc.body.url))).status).toBe(404);
    expect((await fetch(local(sc2.body.url))).status).toBe(200);
    expect((await api("POST", "/api/teams/acme/screen", { off: true }, token)).body.screen).toBe(false);
    expect((await fetch(local(sc2.body.url))).status).toBe(404);

    // The team page for members: sign in with GitHub.
    const get = (path: string, cookie = "") => fetch(base + path, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });
    let r = await get("/t/acme");
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/auth/github?next=%2Ft%2Facme");
    const signIn = async (code: string): Promise<string> => {
      const start = await get("/auth/github?next=/t/acme");
      expect(start.status).toBe(302);
      const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
      expect(start.headers.get("Location")).toContain("client_id=Iv-test");
      const stateCookie = start.headers.getSetCookie()[0].split(";")[0];
      expect((await get(`/auth/github/callback?code=${code}&state=wrong`, stateCookie)).status).toBe(400);
      const cb = await get(`/auth/github/callback?code=${code}&state=${state}`, stateCookie);
      expect(cb.status).toBe(302);
      expect(cb.headers.get("Location")).toBe("/t/acme");
      const session = cb.headers.getSetCookie().find((c) => c.startsWith("ts_session="))!;
      expect(session).toContain("HttpOnly");
      return session.split(";")[0];
    };
    const devCookie = await signIn("dev");
    r = await get("/t/acme", devCookie);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("private, no-store");
    const member = await r.text();
    expect(member).toContain("acme · PRs");
    expect(member).toContain("signed in as dev");
    // mallory is not a member of acme
    const malloryCookie = await signIn("mallory");
    r = await get("/t/acme", malloryCookie);
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("mallory is not a member of acme on GitHub");
    expect((await get("/t/nosuchteam", devCookie)).status).toBe(404);
    // sign out: the session stops
    r = await get("/auth/logout?next=/t/acme", devCookie);
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()[0]).toContain("Max-Age=0");
    const out = await r.text();
    expect(out).toContain("Signed out");
    expect(out).toContain('href="/auth/github?next=%2Ft%2Facme"');
    expect((await get("/t/acme", devCookie)).status).toBe(302);

    // A webhook that Slack removed: a clear error.
    await api("PUT", "/api/teams/acme", { slack_webhook: slackUrl("gone") }, token);
    const gone = await api("POST", "/api/teams/acme/post", undefined, token);
    expect(gone.status).toBe(502);
    expect(gone.body.error).toContain("Slack answered 404");
    expect((await api("DELETE", "/api/teams/acme", undefined, token)).status).toBe(200);
    expect((await api("GET", "/api/teams/acme", undefined, token)).status).toBe(404);
  });

  it("deletes all data of the person", async () => {
    expect((await api("DELETE", "/api/me", undefined, token)).status).toBe(200);
    expect((await api("GET", "/u/dev")).status).toBe(404);
    expect((await api("GET", "/api/me", undefined, token)).status).toBe(401);
  });
});

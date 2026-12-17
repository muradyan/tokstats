import { describe, expect, it } from "vitest";
import { level, renderCard, shortTokens } from "../src/card";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { caseSection, checkCases } from "../src/cases";
import { appJwt, factsOf, factsQuery, prOwner, prQuery } from "../src/github";
import { isGenerated, layersOf, prSize } from "../src/layers";
import { computeProfile, computeWork, streaks } from "../src/profile";
import { BadRow, checkRow } from "../src/rows";
import { signedOutPage, teamNoAccessPage, teamScreenPage } from "../src/page";
import type { TeamWeek } from "../src/team";
import { BadSettings, DEFAULT_SETTINGS, GhPr, compact, deployWorkflows, deploysByWeek, isProdRun, storedSettings, weekRange, addWeeks, checkSettings, prCheck, oldWeek, people, reviewStatus, slackPayload, teamHome, slackText, summarizeWeek, waitingList, weekOf } from "../src/team";

function slots(...indexes: number[]): string {
  const b = new Uint8Array(36);
  for (const i of indexes) b[i >> 3] |= 1 << (i & 7);
  return btoa(String.fromCharCode(...b));
}

const base = {
  host: "laptop",
  date: "2026-11-20",
  tokens: { "claude-opus-5-5": [10, 500, 1000, 100] },
  slots: slots(100, 101, 102),
  sessions: 1,
  prompts: 3,
  commits: 2,
  lines_added: 40,
  lines_removed: 3,
  languages: { Python: 4 },
  prs: ["https://github.com/dev/shop/pull/7"],
};

describe("checkRow", () => {
  it("accepts a valid row and fills defaults", () => {
    const r = checkRow(base);
    expect(r.tool_calls).toBe(0);
    expect(r.legacy).toBe(false);
    expect(r.tokens["claude-opus-5-5"]).toEqual([10, 500, 1000, 100]);
  });

  it("refuses bad values", () => {
    expect(() => checkRow({ ...base, date: "2026-13-40" })).toThrow(BadRow);
    expect(() => checkRow({ ...base, host: "a b" })).toThrow(BadRow);
    expect(() => checkRow({ ...base, prompts: -1 })).toThrow(BadRow);
    expect(() => checkRow({ ...base, prs: ["https://evil.example/pull/1"] })).toThrow(BadRow);
    expect(() => checkRow({ ...base, tokens: { m: [0, 300_000_000, 0, 0] } })).toThrow(/output tokens/);
    expect(() => checkRow({ ...base, slots: "abc" })).toThrow(BadRow);
    expect(() => checkRow({ ...base, date: "2099-01-01" })).toThrow(/range/);
  });
});

describe("computeProfile", () => {
  const now = new Date("2026-11-22T12:00:00Z");

  it("counts the union of active slots once when two hosts share a day", () => {
    const a = checkRow(base);
    const b = checkRow({ ...base, host: "macmini", slots: slots(101, 102, 103), prs: [] });
    const p = computeProfile("dev", [a, b], [], now);
    expect(p.activity.daily_minutes["2026-11-20"]).toBe(20); // slots 100..103
    expect(p.tokens.total).toBe(2 * 1610);
    expect(p.hosts).toBe(2);
    expect(p.outcomes.prs).toBe(1);
  });

  it("counts a PR as merged only after the server check, with the owner as the author", () => {
    const r = checkRow({
      ...base,
      prs: ["https://github.com/dev/shop/pull/7", "https://github.com/dev/shop/pull/8", "https://github.com/x/y/pull/1"],
    });
    const p = computeProfile("Dev", [r], [
      { url: "https://github.com/dev/shop/pull/7", state: "MERGED", merged: 1, author: "dev" },
      { url: "https://github.com/dev/shop/pull/8", state: "MERGED", merged: 1, author: "someone" },
      { url: "https://github.com/x/y/pull/1", state: null, merged: 0, author: null },
    ], now);
    expect(p.outcomes.merged_prs_verified).toBe(1);
    expect(p.outcomes.prs_checked).toBe(2);
    expect(p.outcomes.merged_pr_repositories).toBe(1);
    expect(p.months[0].merged_prs).toBe(1);
  });

  it("counts the merged PRs of the other logins of the person, and does not show them", () => {
    const r = checkRow({
      ...base,
      prs: ["https://github.com/dev/shop/pull/7", "https://github.com/acme/app/pull/3", "https://github.com/acme/app/pull/4"],
    });
    const prs = [
      { url: "https://github.com/dev/shop/pull/7", state: "MERGED", merged: 1, author: "dev" },
      { url: "https://github.com/acme/app/pull/3", state: "MERGED", merged: 1, author: "Dev-Work" },
      { url: "https://github.com/acme/app/pull/4", state: "MERGED", merged: 1, author: "someone" },
    ];
    expect(computeProfile("dev", [r], prs, now).outcomes.merged_prs_verified).toBe(1);
    const p = computeProfile("dev", [r], prs, now, ["dev-work"]);
    expect(p.outcomes.merged_prs_verified).toBe(2);
    expect(p.outcomes.merged_pr_repositories).toBe(2);
    expect(JSON.stringify(p)).not.toContain("dev-work");
  });

  it("marks estimated tokens and days with no minutes", () => {
    const legacy = checkRow({ host: "laptop", date: "2026-10-01", legacy: true, approx_tokens: 5000, sessions: 2 });
    const p = computeProfile("dev", [legacy, checkRow(base)], [], now);
    expect(p.activity.daily_minutes["2026-10-01"]).toBeNull();
    expect(p.tokens.approx).toBe(5000);
    expect(p.activity.active_days).toBe(2);
  });
});

describe("streaks", () => {
  it("finds the longest and the current streak", () => {
    expect(streaks(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-10", "2026-11-11"], "2026-11-12")).toEqual({
      longest: 3,
      current: 2,
    });
    expect(streaks([], "2026-11-12")).toEqual({ longest: 0, current: 0 });
  });
});

describe("card", () => {
  it("formats numbers as the CLI does", () => {
    expect(shortTokens(19.02e9)).toBe("19B");
    expect(shortTokens(4.56e6)).toBe("4.6M");
    expect(shortTokens(345_600)).toBe("346k");
    expect(level(null)).toBe(2);
    expect(level(400)).toBe(4);
  });

  it("renders an SVG and escapes the login", () => {
    const p = computeProfile("a<b", [checkRow(base)], [], new Date("2026-11-22T00:00:00Z"));
    const svg = renderCard(p, "auto", new Date("2026-11-22T00:00:00Z"));
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("a&lt;b");
    expect(svg).toContain("2026-11-20: 15 min");
  });
});

describe("prQuery", () => {
  it("builds one aliased query per PR", () => {
    const q = prQuery(["https://github.com/dev/shop/pull/7"]);
    expect(q).toContain('p0: repository(owner: "dev", name: "shop") { pullRequest(number: 7)');
  });
});

describe("GitHub App", () => {
  it("signs a JWT with a PKCS#1 key from GitHub", async () => {
    const k = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = k.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const now = Date.parse("2026-12-01T00:00:00Z");
    const jwt = await appJwt({ GITHUB_API: "", GITHUB_APP_ID: "77", GITHUB_APP_KEY: pem }, now);
    const [h, c, s] = jwt.split(".");
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${c}`);
    expect(v.verify(k.publicKey, Buffer.from(s, "base64url"))).toBe(true);
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    expect(claims.iss).toBe("77");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  });

  it("finds the owner of a PR", () => {
    expect(prOwner("https://github.com/KerpakTech/app/pull/3")).toBe("kerpaktech");
    expect(prOwner("https://example.com/x")).toBeNull();
  });
});

describe("layers", () => {
  it("sorts paths into layers", () => {
    expect(layersOf("db/migrations/0042_orders.sql")).toEqual(["database"]);
    expect(layersOf("src/api/orders.py")).toEqual(["api"]);
    expect(layersOf("src/auth/session.py")).toEqual(["auth", "backend"]);
    expect(layersOf("web/components/Cart.tsx")).toEqual(["ui"]);
    expect(layersOf("tests/test_orders.py")).toEqual(["tests"]);
    expect(layersOf("src/cart.test.ts")).toEqual(["tests"]);
    expect(layersOf("pkg/orders/service_test.go")).toEqual(["tests"]);
    expect(layersOf(".github/workflows/ci.yml")).toEqual(["infrastructure"]);
    expect(layersOf("infra/main.tf")).toEqual(["infrastructure"]);
    expect(layersOf("Dockerfile")).toEqual(["infrastructure"]);
    expect(layersOf("ios/App/AppDelegate.swift")).toEqual(["mobile"]);
    expect(layersOf("README.md")).toEqual(["docs"]);
    expect(layersOf("pyproject.toml")).toEqual(["config"]);
    expect(layersOf("src/orders/service.go")).toEqual(["backend"]);
  });

  it("finds generated files", () => {
    for (const p of ["package-lock.json", "web/yarn.lock", "go.sum", "src/__snapshots__/a.snap", "dist/app.min.js", "api/orders.pb.go", "vendor/x/y.go"]) {
      expect(isGenerated(p)).toBe(true);
    }
    expect(isGenerated("src/build.py")).toBe(false);
    expect(isGenerated("src/generator.ts")).toBe(false);
  });

  it("leaves generated files out of the size", () => {
    const s = prSize({ additions: 1100, deletions: 10, changedFiles: 3 }, [
      { path: "src/a.py", additions: 100, deletions: 10 },
      { path: "uv.lock", additions: 1000, deletions: 0 },
      { path: "README.md", additions: 0, deletions: 0 },
    ]);
    expect(s).toEqual({ additions: 100, deletions: 10, files: 2, generated_files: 1, layers: ["backend", "docs"] });
  });
});

describe("PR facts", () => {
  it("asks for sizes, files and reviews", () => {
    const q = factsQuery(["https://github.com/dev/shop/pull/7"]);
    expect(q).toContain("changedFiles");
    expect(q).toContain("files(first: 100)");
    expect(q).toContain("reviews(first: 100)");
  });

  it("counts reviews by other people only, and keeps no paths", () => {
    const f = factsOf("u", {
      additions: 10, deletions: 2, changedFiles: 1, createdAt: "2026-11-01T00:00:00Z", mergedAt: "2026-11-01T06:30:00Z",
      author: { login: "Dev" }, mergedBy: { login: "dev" },
      files: { nodes: [{ path: "src/secret_project/a.py", additions: 10, deletions: 2 }] },
      reviews: { nodes: [
        { state: "COMMENTED", author: { login: "dev" } },
        { state: "PENDING", author: { login: "a" } },
        { state: "CHANGES_REQUESTED", author: { login: "a" } },
        { state: "APPROVED", author: { login: "b" } },
        { state: "APPROVED", author: null },
      ] },
    });
    expect(f).toMatchObject({ readable: true, reviews: 2, changes_requested: 1, reviewers: 2, hours_to_merge: 6.5, files: 1, merged_by_other: false });
    expect(JSON.stringify(f)).not.toContain("secret_project");
    expect(factsOf("u", null)).toEqual({ url: "u", readable: false });
  });
});

describe("work", () => {
  const pr = (n: number, extra: Record<string, unknown>) => ({
    url: `https://github.com/dev/shop/pull/${n}`, state: "MERGED", merged: 1, author: "dev", ...extra,
  });

  it("shows sizes, layers, reviews and how long a repository was kept", () => {
    const w = computeWork([
      pr(1, { merged_at: "2025-01-01T00:00:00Z", additions: 5, deletions: 0, files: 1, layers: '["docs"]', reviews: 0, merged_by_other: 0, hours_to_merge: 0 }),
      pr(2, { merged_at: "2025-06-01T00:00:00Z", additions: 300, deletions: 50, files: 6, layers: '["api","backend","database","tests"]', reviews: 2, changes_requested: 1, merged_by_other: 1, hours_to_merge: 30 }),
      pr(3, { merged_at: "2026-02-01T00:00:00Z", additions: 2500, deletions: 10, files: 40, layers: '["ui"]', reviews: 0, merged_by_other: 1, hours_to_merge: 2 }),
      pr(4, { merged_at: "2026-03-01T00:00:00Z" }), // no facts yet
    ]);
    expect(w.prs_with_facts).toBe(3);
    expect(w.lines).toEqual({ median: 350, p90: 2510 });
    expect(w.sizes).toEqual({ tiny: 1, small: 0, medium: 1, large: 0, huge: 1 });
    expect(w.cross_cutting).toBe(1);
    expect(w.with_tests).toBe(1);
    expect(w.repositories).toEqual({ total: 1, over_6_months: 1, over_12_months: 1 });
    expect(w.period).toEqual({ from: "2025-01-01", to: "2026-03-01", months: 13.9 });
  });

  it("is empty when no PR has facts", () => {
    const w = computeWork([]);
    expect(w.prs_with_facts).toBe(0);
    expect(w.period).toEqual({ from: null, to: null, months: 0 });
  });
});

describe("case studies", () => {
  const ok = { url: "https://github.com/dev/shop/pull/7", problem: "x".repeat(30), hard_part: "y".repeat(30), result: "z".repeat(30) };

  it("checks the input", () => {
    expect(checkCases({ cases: [ok] })[0].effort).toBeNull();
    expect(() => checkCases({ cases: [{ ...ok, url: "https://evil.example/pull/1" }] })).toThrow(BadRow);
    expect(() => checkCases({ cases: [ok, ok] })).toThrow(/two times/);
    expect(() => checkCases({ cases: [{ ...ok, problem: "a".repeat(701) }] })).toThrow(/too long/);
    expect(() => checkCases({ cases: [{ ...ok, effort: { prompts: -1 } }] })).toThrow(/effort/);
    expect(checkCases({ cases: [{ ...ok, problem: "line\u0000 one\n\n\n\nline two is here", effort: { tests: 3, other: 9 } }] })[0]).toMatchObject({
      problem: "line one\n\nline two is here",
      effort: { tests: 3 },
    });
  });

  it("escapes the text of the person", () => {
    const html = caseSection([
      { public: false, title: "hidden", url: null, repo: null, merged_at: "2026-11-20T00:00:00Z", lines: 10, files: 1, layers: ["api"],
        problem: "<script>alert(1)</script> is not run", hard_part: "b".repeat(20), result: "c".repeat(20), effort: null },
    ]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("hidden");
  });
});

// ---------------------------------------------------------------- teams

function teamPr(n: number, o: Partial<GhPr> = {}): GhPr {
  return {
    number: n,
    url: `https://github.com/acme/${o.repository?.nameWithOwner?.split("/")[1] ?? "api"}/pull/${n}`,
    repository: { nameWithOwner: "acme/api" },
    author: { login: "ann", __typename: "User" },
    createdAt: "2026-12-08T09:00:00Z",
    mergedAt: "2026-12-08T09:05:00Z",
    additions: 40,
    deletions: 10,
    changedFiles: 1,
    files: { nodes: [{ path: "src/orders.py", additions: 40, deletions: 10 }] },
    reviews: { nodes: [] },
    comments: { nodes: [] },
    ...o,
  };
}

describe("teams", () => {
  const s = DEFAULT_SETTINGS;

  it("finds the Monday of a week", () => {
    expect(weekOf(Date.parse("2026-12-17T10:00:00Z"))).toBe("2026-12-14");
    expect(weekOf(Date.parse("2026-12-14T00:00:00Z"))).toBe("2026-12-14");
    expect(weekOf(Date.parse("2026-12-13T23:59:00Z"))).toBe("2026-12-07");
    expect(addWeeks("2026-12-14", -1)).toBe("2026-12-07");
    // a week is Monday to Sunday: the label shows the weekend too
    expect(weekRange("2026-12-07")).toBe("7–13 Dec");
    expect(weekRange("2026-11-30")).toBe("30 Nov–6 Dec");
    expect([950, 1234, 54321, 1_250_000, 12_000_000].map(compact)).toEqual(["950", "1.2K", "54K", "1.3M", "12M"]);
  });

  it("checks the settings", () => {
    expect(checkSettings({ ai_bots: ["claude[bot]"] }).ai_bots).toEqual(["claude"]);
    expect(() => checkSettings({ ai_marker: "(" })).toThrow(BadSettings);
    expect(() => checkSettings({ risky: ["tests"] })).toThrow(BadSettings);
    expect(() => checkSettings({ post_hour: 24 })).toThrow(BadSettings);
  });

  it("counts AI reviews by marker or bot, and human reviews before the merge only", () => {
    const merged = Date.parse("2026-12-08T10:00:00Z");
    const marker = teamPr(1, { comments: { nodes: [{ author: { login: "ann" }, createdAt: "2026-12-08T09:30:00Z", body: "## AI review (independent agent)\nok" }] } });
    expect(prCheck(marker, s, merged)).toEqual({ ai: true, human: false, found: [], first: Date.parse("2026-12-08T09:30:00Z"), approved: false, approvers: [], bot_approved: false, first_approval: null });
    const late = teamPr(2, { comments: { nodes: [{ author: { login: "ann" }, createdAt: "2026-12-08T11:00:00Z", body: "AI review: fine" }] } });
    expect(prCheck(late, s, merged).ai).toBe(false);
    const bot = teamPr(3, { reviews: { nodes: [{ author: { login: "coderabbitai", __typename: "Bot" }, state: "COMMENTED", submittedAt: "2026-12-08T09:10:00Z", body: "Walkthrough" }] } });
    expect(prCheck(bot, s, merged)).toMatchObject({ ai: true, human: false, found: [] });
    const human = teamPr(4, {
      reviews: { nodes: [
        { author: { login: "ann" }, state: "COMMENTED", submittedAt: "2026-12-08T09:10:00Z", body: "self" },
        { author: { login: "bob" }, state: "CHANGES_REQUESTED", submittedAt: "2026-12-08T09:20:00Z", body: "" },
        { author: { login: "cid" }, state: "APPROVED", submittedAt: "2026-12-08T09:40:00Z", body: "", comments: { totalCount: 0 } },
        { author: { login: "dan" }, state: "PENDING", submittedAt: null, body: "" },
      ] },
    });
    // the first review: bob at 09:20 (the author's own comment at 09:10 does not count)
    expect(prCheck(human, s, merged)).toEqual({ ai: false, human: true, found: ["bob"], first: Date.parse("2026-12-08T09:20:00Z"), approved: true, approvers: [["cid", false]], bot_approved: false, first_approval: Date.parse("2026-12-08T09:40:00Z") });
  });

  it("sums a week, and writes the flow week over week in the post", () => {
    const prs = [
      teamPr(1, { comments: { nodes: [{ author: { login: "ann" }, createdAt: "2026-12-08T09:01:00Z", body: "AI review: approve" }] } }),
      teamPr(2, { createdAt: "2026-12-08T08:00:00Z", files: { nodes: [{ path: "db/migrations/1.sql", additions: 40, deletions: 10 }] },
        reviews: { nodes: [{ author: { login: "bob" }, state: "APPROVED", submittedAt: "2026-12-08T08:30:00Z", body: "", comments: { totalCount: 2 } }] } }),
      teamPr(3, { files: { nodes: [{ path: "terraform/main.tf", additions: 40, deletions: 10 }] } }),
      teamPr(4, { comments: { nodes: [{ author: { login: "ann" }, createdAt: "2026-12-08T09:01:00Z", body: "AI review" }] } }),
      teamPr(5, { comments: { nodes: [{ author: { login: "ann" }, createdAt: "2026-12-08T09:01:00Z", body: "AI review" }] } }),
      teamPr(6, { author: { login: "dependabot", __typename: "Bot" } }),
      teamPr(7, { author: { login: "bob", __typename: "User" }, repository: { nameWithOwner: "acme/web" },
        comments: { nodes: [{ author: { login: "bob" }, createdAt: "2026-12-08T09:01:00Z", body: "AI review" }] } }),
      teamPr(1, {}), // the same PR two times
    ];
    const w = summarizeWeek("2026-12-07", prs, s);
    expect(w).toMatchObject({ merged: 6, bot_prs: 1, repos: 2, people: 2, checked: 5, ai: 4, human: 1, risky: 2, risky_human: 1, fast_unchecked: 1 });
    // merged, reviewed, lines, added, removed (each test PR: +40 −10)
    expect(w.by_author).toEqual({ ann: [5, 4, 250, 200, 50], bob: [1, 1, 50, 40, 10] });
    // wait for the first review: 1 min (PRs 1, 4, 5, 7) and 30 min (PR 2)
    expect(w.wait_median).toBe(0);
    expect(w.wait_p90).toBe(0.3);
    expect(w.found).toEqual({ bob: 1 });

    const prev = { ...w, week: "2026-11-30", merged: 4, opened: 5, checked: 3, wait_median: 2, hours_median: 3,
      by_repo: [["acme/api", 3, 3], ["acme/old", 1, 1]] as [string, number, number][], by_author: { ann: [2, 2, 100], cid: [2, 1, 20] } as TeamWeek["by_author"] };
    const text = slackText("acme", { ...w, opened: 8 }, [prev], { list: [
      { url: "https://github.com/acme/api/pull/9", repo: "api", number: 9, days: 3, waits_for: ["cid"] },
    ], stale: 2 }, s).join("\n\n");
    expect(text).toContain("*Merged:* 6 PRs (the week before 4, +50%) · *opened:* 8 (the week before 5, +60%) · 2 repos, 2 people (and 1 PRs from bots)");
    expect(text).toContain("*Wait for the first review:* median 0 min, p90 18 min (the week before: median 2 h)");
    expect(text).toContain("*Reviewed before the merge:* 83% (AI review 67%, human review 17%) · the week before 75%");
    expect(text).toContain("risky PRs (database, auth, infrastructure) with a human review: 1 of 2");
    expect(text).toContain("*Merged PRs by person, last 2 weeks* (total: 7–13 Dec · 30 Nov–6 Dec · lines added and removed):\n• ann: *7*: 5 · 2 · 350 lines (50 per PR)\n• cid: *2*: 0 · 2 · 20 lines (10 per PR)\n• bob: *1*: 1 · 0 · +40 −10 lines (50 per PR)");
    expect(text).toContain("*Most active repos* (merged PRs, 7–13 Dec · 30 Nov–6 Dec):\n• api: 5 · 3\n• web: 1 · 0\n• old: 0 · 1");
    expect(text).toContain("<https://github.com/acme/api/pull/9|api#9> 3 days, waits for cid");
    expect(text).toContain("*Thanks* for reviews that found something (changes requested or review comments): bob (1)");
    expect(text).toContain("2 open PRs are older than 30 days.");
    const payload = slackPayload(slackText("acme", w, [], { list: [], stale: 0 }, s)) as any;
    expect(payload.blocks[0].type).toBe("section");
    expect(payload.text).not.toContain("*");
  });

  it("does not count a setup error of a review bot as a review", () => {
    const merged = Date.parse("2026-12-08T10:00:00Z");
    const err = teamPr(1, { comments: { nodes: [{ author: { login: "claude", __typename: "Bot" }, createdAt: "2026-12-08T09:30:00Z",
      body: "Claude Approvals: More than one Claude organization is connected to this GitHub account, and none has been chosen." }] } });
    expect(prCheck(err, s, merged).ai).toBe(false);
    const ok = teamPr(2, { comments: { nodes: [{ author: { login: "claude", __typename: "Bot" }, createdAt: "2026-12-08T09:30:00Z", body: "Code review: 2 findings" }] } });
    expect(prCheck(ok, s, merged).ai).toBe(true);
    // settings stored before ai_ignore existed get the default
    const { ai_ignore, ...old } = DEFAULT_SETTINGS;
    expect(storedSettings(JSON.stringify(old)).ai_ignore).toBe(ai_ignore);
  });

  it("renders the screen page: this week, week over week, people, repos, waiting", () => {
    const w = { ...summarizeWeek("2026-12-14", [
      teamPr(1, { comments: { nodes: [{ author: { login: "ann" }, createdAt: "2026-12-08T09:01:00Z", body: "AI review" }] } }),
      teamPr(2, { reviews: { nodes: [{ author: { login: "bob" }, state: "CHANGES_REQUESTED", submittedAt: "2026-12-08T09:02:00Z", body: "" }] } }),
      teamPr(3, { author: { login: "<eve>", __typename: "User" } }),
    ], s), opened: 7 };
    const lastWeek = { ...w, week: "2026-12-07", merged: 10, opened: 12, wait_median: 5, by_author: { ann: [4, 4, 400, 300, 100] } as TeamWeek["by_author"] };
    const html = teamScreenPage("acme", s, w, [w, lastWeek], { computed: Date.parse("2026-12-17T10:00:00Z"), waiting: [
      { url: "https://github.com/acme/api/pull/9", repo: "api", number: 9, days: 2, waits_for: ["<cid>"] },
    ], total: 3, stale: 4 });
    expect(html).toContain("<h1>acme · PRs</h1>");
    expect(html).toContain("updated 10:00 UTC");
    expect(html).toContain("last week 10");
    expect(html).toContain("last week 12");
    expect(html).toContain("median · last week 5 h");
    expect(html).toContain(">3</div><div class=\"sub\">the oldest: 2 days");
    expect(html).toContain("This week: 14–20 Dec (Monday to Sunday, UTC)");
    // charts: columns by week (this week last), bars for people, repos and waiting PRs
    expect(html).toContain('title="7–13 Dec: 12 opened, 10 merged"');
    expect(html).toContain('title="This week so far: 7 opened, 3 merged"');
    expect(html).toContain("7–13<br>Dec");
    // ann: 4 the week before, 2 this week -> total 6, in a heat table
    expect(html).toMatch(/<td class="name">ann<\/td><td class="n hc"[^>]*>4<\/td><td class="n hc cur"[^>]*>2<\/td><td class="n tot">6<\/td>/);
    // ann: 2 PRs of +40 −10 this week and +300 −100 the week before
    expect(html).toContain("ann: 6 merged PRs, 380 lines added and 120 removed in 2 weeks");
    expect(html).toContain('<td class="n tot">6</td><td class="n hl"><span class="add">+380</span> <span class="rem">−120</span></td>');
    expect(html).toContain('<td class="name">&lt;eve&gt;</td>');
    expect(html).toContain("<b>2</b> <span class=\"m\">days</span>");
    expect(html).toContain("waits for &lt;cid&gt;");
    expect(html).not.toContain("Reviews this week");
    expect(html).toContain('<body class="screen">');
    expect(html).toContain("4 open PRs are older than 30 days");
    expect(html).toContain('http-equiv="refresh" content="900"');
    expect(teamScreenPage("acme", s, null, [], null)).toContain("The first data comes within one hour");
  });

  it("lists open PRs that wait for a check, oldest first", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    const open = [
      teamPr(1, { mergedAt: null, createdAt: "2026-12-15T09:00:00Z" }),
      teamPr(2, { mergedAt: null, createdAt: "2026-12-10T09:00:00Z", reviewRequests: { nodes: [{ requestedReviewer: { login: "bob" } }, { requestedReviewer: { name: "backend" } }] } }),
      teamPr(3, { mergedAt: null, createdAt: "2026-12-17T09:00:00Z" }), // less than 1 day
      teamPr(4, { mergedAt: null, createdAt: "2026-12-09T09:00:00Z", comments: { nodes: [{ author: { login: "ann" }, createdAt: "2026-12-09T10:00:00Z", body: "AI review" }] } }),
      teamPr(5, { mergedAt: null, createdAt: "2026-12-01T09:00:00Z", author: { login: "renovate", __typename: "Bot" } }),
      teamPr(6, { mergedAt: null, createdAt: "2025-01-01T09:00:00Z" }), // stale
    ];
    const wl = waitingList(open, s, now);
    expect(wl.list.map((w) => [w.number, w.days, w.waits_for])).toEqual([
      [2, 7, ["bob", "backend"]],
      [1, 2, []],
    ]);
    expect(wl.stale).toBe(1);
  });
});

describe("teamHome", () => {
  it("shows the one team at / and sends /t/ORG there", () => {
    expect(teamHome("acme", "/")).toBe("page");
    expect(teamHome("acme", "/t/acme")).toBe("redirect");
    expect(teamHome("acme", "/t/ACME")).toBe("redirect");
  });
  it("keeps the other paths, and every path without TEAM_HOME", () => {
    expect(teamHome("acme", "/t/acme/screenkey12345678901234")).toBeNull();
    expect(teamHome("acme", "/t/other")).toBeNull();
    expect(teamHome("acme", "/privacy")).toBeNull();
    expect(teamHome(undefined, "/")).toBeNull();
    expect(teamHome("", "/t/acme")).toBeNull();
  });
});

describe("team sign-in pages", () => {
  it("offers another account only when the viewer is not a member", () => {
    const member = teamNoAccessPage("acme", "bob", "bob is not a member of acme on GitHub.");
    expect(member).toContain('href="/auth/logout?next=%2Ft%2Facme"');
    const app = teamNoAccessPage("acme", "bob", "the GitHub App x is not installed on acme", { installUrl: "https://github.com/apps/x/installations/new" });
    expect(app).not.toContain("/auth/logout");
    expect(app).toContain("Another GitHub account does not help");
    expect(app).toContain('href="https://github.com/apps/x/installations/new"');
  });
  it("does not sign in again by itself after sign-out", () => {
    const out = signedOutPage("/");
    expect(out).toContain("Signed out");
    expect(out).toContain('href="/auth/github?next=%2F"');
    expect(out).not.toContain("http-equiv");
  });
});

describe("oldWeek", () => {
  const week = (by_author: TeamWeek["by_author"]) => ({ by_author }) as TeamWeek;
  it("finds a stored week without lines added and removed", () => {
    expect(oldWeek(week({ ann: [2, 1, 30] }))).toBe(true);
    expect(oldWeek(week({ ann: [2, 1, 30, 20, 10], bob: [1, 0] }))).toBe(true);
  });
  it("keeps a week in the current format, and an empty week", () => {
    const cur = (by_author: TeamWeek["by_author"]) => ({ by_author, by_status: {}, approvals: {} }) as unknown as TeamWeek;
    expect(oldWeek(cur({ ann: [2, 1, 30, 20, 10] }))).toBe(false);
    expect(oldWeek(cur({}))).toBe(false);
    // a week from before the review status
    expect(oldWeek(week({ ann: [2, 1, 30, 20, 10] }))).toBe(true);
  });
});

describe("deployment frequency", () => {
  const s = DEFAULT_SETTINGS;
  const run = (o: Partial<import("../src/team").GhRun>) => ({ id: 1, head_branch: "main", event: "push", conclusion: "success", created_at: "2026-12-08T10:00:00Z", ...o });

  it("finds the deploy workflows, not tests or previews", () => {
    const wfs = deployWorkflows([
      { id: 1, name: "Deploy", path: ".github/workflows/deploy.yml", state: "active" },
      { id: 2, name: "CI", path: ".github/workflows/ci.yml", state: "active" },
      { id: 3, name: "Deploy ECS prod when a release tag is pushed", path: ".github/workflows/release-deploy.yml", state: "active" },
      { id: 4, name: "Deploy preview", path: ".github/workflows/preview.yml", state: "active" },
      { id: 5, name: "E2E dev", path: ".github/workflows/e2e-deploy-dev.yml", state: "active" },
      { id: 6, name: "Deploy (old)", path: ".github/workflows/deploy-old.yml", state: "disabled_manually" },
      { id: 7, name: "release", path: ".github/workflows/release.yml", state: "active" },
    ], s);
    expect(wfs.map((w) => w.id)).toEqual([1, 3]);
  });

  it("counts a successful run on the default branch, a release or a version tag as a prod deploy", () => {
    expect(isProdRun(run({}), "main")).toBe(true);
    expect(isProdRun(run({ head_branch: "dev" }), "main")).toBe(false);
    expect(isProdRun(run({ conclusion: "failure" }), "main")).toBe(false);
    expect(isProdRun(run({ head_branch: "v1.4.0", event: "push" }), "main")).toBe(true);
    expect(isProdRun(run({ head_branch: "1.2.3-rc.1" }), "main")).toBe(true);
    expect(isProdRun(run({ head_branch: "feat/x", event: "release" }), "main")).toBe(true);
    expect(isProdRun(run({ head_branch: "dev", event: "workflow_dispatch", display_title: "Deploy prod" }), "main")).toBe(true);
    expect(isProdRun(run({ head_branch: "dev", event: "workflow_dispatch", display_title: "Deploy dev" }), "main")).toBe(false);
  });

  it("sums the deploys and the repos for each week (Monday to Sunday)", () => {
    const d = deploysByWeek([
      { repo: "acme/api", at: Date.parse("2026-12-07T09:00:00Z") },
      { repo: "acme/api", at: Date.parse("2026-12-13T23:00:00Z") }, // Sunday: the same week
      { repo: "acme/web", at: Date.parse("2026-12-10T09:00:00Z") },
      { repo: "acme/web", at: Date.parse("2026-12-14T00:30:00Z") }, // Monday: the next week
    ]);
    expect(d).toEqual({ "2026-12-07": { deploys: 3, repos: 2 }, "2026-12-14": { deploys: 1, repos: 1 } });
  });

  it("shows the deploy chart, or what is missing", () => {
    const w = { ...summarizeWeek("2026-12-14", [teamPr(1)], s), opened: 1 };
    const live = { computed: Date.parse("2026-12-17T10:00:00Z"), waiting: [], total: 0, stale: 0 };
    const ok = teamScreenPage("acme", s, w, [w], live, null, {
      status: "ok", weeks: { "2026-12-14": { deploys: 12, repos: 3 } }, repos_with_deploys: 5, repos_scanned: 9, repos_total: 9,
    });
    expect(ok).toContain("Prod deploys per week");
    expect(ok).toContain('title="This week so far: 12 prod deploys in 3 repos"');
    expect(ok).toContain("successful prod runs of the deploy workflows in 5 repos");
    const pending = teamScreenPage("acme", s, w, [w], live, null, { status: "pending", weeks: {}, repos_with_deploys: 1, repos_scanned: 4, repos_total: 9 });
    expect(pending).toContain("first read: 4 of 9 repos so far");
    const noAccess = teamScreenPage("acme", s, w, [w], live, null, { status: "no_access", weeks: {}, repos_with_deploys: 0, repos_scanned: 0, repos_total: 0 });
    expect(noAccess).toContain('needs the permission "Actions: read"');
    expect(teamScreenPage("acme", s, w, [w], live)).not.toContain("Prod deploys");
  });
});

describe("review status and approvals", () => {
  const s = DEFAULT_SETTINGS;
  const merged = Date.parse("2026-12-08T10:00:00Z");
  const appr = (login: string, at: string, body = "", typename = "User") => ({ author: { login, __typename: typename }, state: "APPROVED", submittedAt: at, body, comments: { totalCount: 0 } });
  const aiNote = { author: { login: "ann" }, createdAt: "2026-12-08T09:05:00Z", body: "AI review: 2 findings" };
  it("gives each merged PR one status", () => {
    const both = teamPr(1, { comments: { nodes: [aiNote] }, reviews: { nodes: [appr("bob", "2026-12-08T09:30:00Z")] } });
    const aiOnly = teamPr(2, { comments: { nodes: [aiNote] } });
    const humanOnly = teamPr(3, { reviews: { nodes: [appr("bob", "2026-12-08T09:30:00Z")] } });
    const none = teamPr(4, { reviews: { nodes: [{ author: { login: "bob" }, state: "COMMENTED", submittedAt: "2026-12-08T09:30:00Z", body: "hm" }] } });
    expect([both, aiOnly, humanOnly, none].map((pr) => reviewStatus(prCheck(pr, s, merged)))).toEqual(["both", "ai", "human", "none"]);
  });
  it("counts approvals once for each reviewer: manual, with an AI review, or by a bot", () => {
    const pr = teamPr(1, { reviews: { nodes: [
      appr("bob", "2026-12-08T09:30:00Z"),
      appr("bob", "2026-12-08T09:40:00Z"), // again after a push: one approval
      appr("cid", "2026-12-08T09:35:00Z", "AI review: no findings"), // an AI review that cid posted
      appr("claude", "2026-12-08T09:20:00Z", "LGTM", "Bot"),
      appr("ann", "2026-12-08T09:50:00Z"), // the author cannot approve
      appr("dan", "2026-12-08T11:00:00Z"), // after the merge
    ] } });
    const c = prCheck(pr, s, merged);
    expect(c.approvers).toEqual([["bob", false], ["cid", true]]);
    expect(c.bot_approved).toBe(true);
    expect(c.approved).toBe(true);
    expect(reviewStatus(c)).toBe("both");
    // only an approval with an AI review: not an approval by a person
    const onlyAi = prCheck(teamPr(2, { reviews: { nodes: [appr("cid", "2026-12-08T09:35:00Z", "AI review: ok")] } }), s, merged);
    expect(onlyAi.approved).toBe(false);
    expect(reviewStatus(onlyAi)).toBe("ai");
  });
  it("sums status, approvals and quick approvals of large PRs for the week", () => {
    const big = { nodes: [{ path: "src/a.ts", additions: 450, deletions: 100 }] };
    const prs = [
      teamPr(1, { createdAt: "2026-12-08T09:00:00Z", additions: 450, deletions: 100, files: big, reviews: { nodes: [appr("bob", "2026-12-08T09:02:00Z")] } }),
      teamPr(2, { mergedAt: "2026-12-08T10:00:00Z", comments: { nodes: [aiNote] }, reviews: { nodes: [appr("cid", "2026-12-08T09:35:00Z", "AI review: ok")] } }),
      teamPr(3, {}),
    ];
    const w = summarizeWeek("2026-12-07", prs, s);
    expect(w.status).toEqual([0, 1, 1, 1]);
    expect(w.by_status).toEqual({ ann: [0, 1, 1, 1] });
    expect(w.approvals).toEqual({ bob: [1, 0], cid: [0, 1] });
    expect(w.quick_large).toBe(1);
    const row = people([w]);
    expect(row.map((x) => [x.login, x.total, x.status, x.approved])).toEqual([
      ["ann", 3, [0, 1, 1, 1], [0, 0]],
      ["bob", 0, [0, 0, 0, 0], [1, 0]],
      ["cid", 0, [0, 0, 0, 0], [0, 1]],
    ]);
    const post = slackText("acme", w, [], { list: [], stale: 0 }, s).join("\n");
    expect(post).toContain("*Review status:* AI review + approval 0% · AI review only 33% · approval only 33% · no review 33%");
    expect(post).toContain("approved less than 5 minutes after they opened: 1");
    expect(post).toContain("• bob: 1 · 0");
    expect(post).toContain("• cid: 0 · 1");
  });
});

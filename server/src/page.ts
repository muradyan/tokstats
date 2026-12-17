// HTML pages: the home page, the public profile, the privacy page.

import { esc, fmtN, renderCard, shortTokens } from "./card";
import { caseSection } from "./cases";
import { Profile, Work } from "./profile";
import { DeployInfo, TeamSettings, TeamWeek, Waiting, activeRepos, compact, dur, people, shortDay, weekRange } from "./team";

// Review status colors (STATUSES order): validated as a categorical set for light
// and dark (dataviz validator); "none" is the neutral gray.
const STATUS_LABELS = ["AI review + approval", "AI review only", "approval only", "no review"];
const STATUS_SHORT = ["AI + approval", "AI only", "approval only", "none"]; // the legend

const REPO = "https://github.com/muradyan/tokstats";

const CSS = `
:root{--bg:#fff;--fg:#1f2328;--muted:#59636e;--line:#d0d7de;--soft:#f6f8fa;--accent:#b84c22}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#30363d;--soft:#161b22;--accent:#ee8a55}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 20px 64px}
a{color:var(--accent)}
h1{font-size:28px;margin:0 0 4px}h2{font-size:19px;margin:36px 0 8px}
p.lead{color:var(--muted);margin:0 0 24px}
code,pre{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--soft);border-radius:6px}
code{padding:2px 5px}pre{padding:12px 14px;overflow:auto}
table{border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:600}
td.n,th.n{text-align:right}
.card svg{max-width:100%;height:auto}
.label{display:inline-block;font-size:12px;padding:1px 7px;border-radius:10px;border:1px solid var(--line);color:var(--muted);white-space:nowrap}
.label.v{border-color:#1a7f37;color:#1a7f37}
.case{border:1px solid var(--line);border-radius:8px;padding:4px 18px 8px;margin:14px 0}
.case h3{font-size:17px;margin:12px 0 4px}
.case .facts{color:var(--muted);font-size:14px;margin:4px 0}
.case dt{font-weight:600;margin-top:10px}.case dd{margin:2px 0 0}.case dd p{margin:4px 0}
.bar{height:10px;border-radius:3px;background:var(--accent);min-width:2px}
footer{margin-top:48px;color:var(--muted);font-size:13px}
main.wide{max-width:1280px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;margin:18px 0}
.tile{border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.tile .big{font-size:44px;font-weight:700;line-height:1.1;font-variant-numeric:tabular-nums}
.tile .big.accent{color:var(--accent)}
.tile .what{font-weight:600}.tile .sub{color:var(--muted);font-size:14px}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:28px}
ul.plain{list-style:none;padding:0;margin:0}ul.plain li{padding:5px 0;border-bottom:1px solid var(--line)}
body.screen{height:100vh;overflow:hidden;font-size:clamp(12px,.9vw,22px)}
body.screen main{max-width:none;height:100vh;padding:1.6vh 1.8vw;display:flex;flex-direction:column;gap:1.6vh}
body.screen .head{display:flex;align-items:baseline;gap:1.2vw;flex-wrap:wrap}
body.screen h1{font-size:clamp(18px,1.7vw,38px);margin:0}
body.screen p.lead{margin:0;font-size:.9em}
body.screen .tiles{margin:0;gap:1.2vw;grid-template-columns:repeat(4,1fr)}
body.screen .tile{padding:1.1vh 1vw}
body.screen .tile .big{font-size:clamp(24px,2.8vw,64px)}
body.screen .tile .sub{font-size:.9em}
body.screen .grid{flex:1;min-height:0;display:grid;grid-template-columns:1.15fr 1.95fr .85fr .8fr;gap:1.4vw}
body.screen .grid>section{min-height:0;overflow:hidden}
body.screen h2{font-size:1.15em;margin:0 0 .8vh}
body.screen table{font-size:1em}
body.screen th,body.screen td{padding:.75vh .3vw;white-space:nowrap}
body.screen table{table-layout:auto;width:100%}body.screen td.name{overflow:hidden;text-overflow:ellipsis;max-width:11vw}
body.screen ul.plain li{padding:.75vh 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
body.screen .note{color:var(--muted);font-size:.8em;margin:0}
body.screen{--gray:#afb8c1}
@media (prefers-color-scheme:dark){body.screen{--gray:#484f58}}
body.screen .legend{display:flex;gap:1vw;font-size:.8em;color:var(--muted);margin:0 0 .6vh;flex-wrap:wrap}
body.screen .key{display:inline-block;width:.8em;height:.8em;border-radius:2px;margin-right:.35em;vertical-align:-.05em}
body.screen .key.s1{background:var(--gray)}body.screen .key.s2{background:var(--accent)}
body.screen .cols-chart{display:flex;align-items:stretch;gap:.5vw;border-bottom:1px solid var(--line);padding-top:1.6em}
body.screen .cc{flex:1;display:flex;align-items:flex-end;justify-content:center;gap:2px;min-width:0}
body.screen .cb{width:min(24px,42%);border-radius:4px 4px 0 0;position:relative;min-height:2px}
body.screen .cb.s1{background:var(--gray)}body.screen .cb.s2{background:var(--accent)}
body.screen .cb.now{opacity:.55}
body.screen .cv{position:absolute;bottom:100%;left:50%;transform:translateX(-50%);font-size:.78em;color:var(--fg);white-space:nowrap;padding-bottom:3px;font-variant-numeric:tabular-nums}
body.screen .cx{display:flex;gap:.5vw;margin-top:.5vh}
body.screen .cx div{flex:1;text-align:center;font-size:.7em;color:var(--muted);line-height:1.2;min-width:0;white-space:nowrap}
body.screen .hrows{display:flex;flex-direction:column;gap:1vh}
body.screen .hrow{display:grid;grid-template-columns:minmax(0,11.5em) 1fr auto;align-items:center;gap:.6vw}
body.screen .hrow.l4{grid-template-columns:minmax(0,11.5em) 1fr auto 3.2em}
body.screen .hrow.w{grid-template-columns:minmax(0,15em) minmax(3em,1fr) auto}
body.screen .hname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body.screen .htrack{display:flex;flex-direction:column;gap:2px}
body.screen .hb{height:.85em;border-radius:0 4px 4px 0;min-width:2px}
body.screen .hb.s1{background:var(--gray);height:.35em}body.screen .hb.s2{background:var(--accent)}
body.screen .hval{font-variant-numeric:tabular-nums;white-space:nowrap;text-align:right}
body.screen .hval .m,body.screen .hl{color:var(--muted)}
body.screen .hl{font-size:.8em;text-align:right;font-variant-numeric:tabular-nums}
body.screen section h2+.legend{margin-top:-.3vh}
body.screen .stack{display:flex;flex-direction:column;gap:1.4vh}
/* The charts share the height of the column, so that all of them fit on the screen. */
body.screen .stack>.chart{min-height:0;display:flex;flex-direction:column}
body.screen .stack>.chart>.cols-chart{flex:1;min-height:2.5em}
body.screen table.heat{border-collapse:separate;border-spacing:2px}
body.screen table.heat th,body.screen table.heat td{border-bottom:0;padding:.6vh .45vw}
body.screen table.heat th.wk{font-size:.75em;line-height:1.2;font-weight:600}
body.screen table.heat td.hc{border-radius:4px;min-width:2.4em}
body.screen table.heat td.hc.cur{box-shadow:inset 0 0 0 1px var(--accent)}
body.screen table.heat td.tot{font-weight:700;padding-left:.8vw}
body.screen table.heat td.name{max-width:10.5em}
body.screen table.heat td.hl{font-size:.78em;line-height:1.15;white-space:nowrap}
body.screen .add{color:var(--fg)}body.screen .rem{color:var(--muted)}
body.screen{--st0:#b84c22;--st1:#257de0;--st2:#00b894;--st3:var(--gray)}
@media (prefers-color-scheme:dark){body.screen{--st0:#e76624;--st1:#338ced;--st2:#00a888}}
body.screen .key.st0{background:var(--st0)}body.screen .key.st1{background:var(--st1)}body.screen .key.st2{background:var(--st2)}body.screen .key.st3{background:var(--st3)}
body.screen .scol{width:min(24px,60%);height:100%;display:flex;flex-direction:column-reverse;gap:2px;position:relative}
body.screen .scol i{display:block;min-height:0}body.screen .scol i:last-child{border-radius:4px 4px 0 0}
body.screen .scol.now{opacity:.55}
body.screen .sbar{display:flex;gap:2px;height:.85em;width:5em}
body.screen .sbar i{display:block;min-width:0}body.screen .sbar i:first-child{border-radius:3px 0 0 3px}body.screen .sbar i:last-child{border-radius:0 3px 3px 0}
body.screen table.heat td.rs{padding-left:.8vw}
@media (max-width:900px){body.screen{height:auto;overflow:auto}body.screen main{height:auto}body.screen .tiles{grid-template-columns:repeat(2,1fr)}body.screen .grid{grid-template-columns:1fr}}
`;

function layout(
  title: string,
  body: string,
  opts: { description?: string; image?: string; refresh?: number; wide?: boolean; noindex?: boolean; screen?: boolean } = {},
): string {
  const meta = [
    `<meta name="description" content="${esc(opts.description ?? "Your AI coding record: merged PRs verified on GitHub, and your Claude Code usage from all hosts and accounts.")}">`,
    `<meta property="og:title" content="${esc(title)}">`,
  ];
  if (opts.image) meta.push(`<meta property="og:image" content="${esc(opts.image)}">`);
  if (opts.refresh) meta.push(`<meta http-equiv="refresh" content="${opts.refresh}">`);
  if (opts.noindex) meta.push(`<meta name="robots" content="noindex,nofollow">`);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${meta.join("")}
<style>${CSS}</style></head>
<body${opts.screen ? ` class="screen"` : ""}><main${opts.wide ? ` class="wide"` : ""}>${body}
${opts.screen ? "" : `<footer><a href="/">tokstats.dev</a> · <a href="${REPO}">source on GitHub</a> · <a href="/privacy">privacy</a></footer>`}
</main></body></html>`;
}

export function homePage(appUrl: string | null = null): string {
  return layout(
    "tokstats · your AI coding record",
    `<h1>tokstats</h1>
<p class="lead">Your AI coding record: merged PRs verified on GitHub, and your Claude Code usage from all hosts and accounts.</p>
<h2>Start</h2>
<pre>pipx install tokstats
tokstats collect          # copy this computer's transcripts into ~/.tokstats
tokstats hook install     # copy each session when it ends
tokstats link             # link this computer to your page on tokstats.dev
tokstats publish          # make your page public</pre>
<p><code>tokstats link</code> uses the GitHub CLI (<code>gh</code>) to prove your GitHub account. Your page is private until you run <code>tokstats publish</code>.</p>
<h2>What goes to the server</h2>
<p>One row for each host and day: token counts per model, active 5-minute slots, counts of sessions, prompts, commits and lines, languages, and the URLs of your PRs. Never prompts, code, file paths or project names. <code>tokstats upload --dry-run</code> shows the exact rows.</p>
<h2>What the page shows</h2>
<p>Merged PRs count only when tokstats.dev itself checks them on GitHub and you are the author. If you use more than one GitHub account (for example a work account), <code>tokstats logins add</code> adds the other account after a proof with a gist, and its merged PRs count too. All other numbers are self-reported, and the page says so.</p>
<h2>PRs in private repositories</h2>
<p>tokstats.dev can read PRs in public repositories. For PRs in private repositories, the owner of the account or organization installs the tokstats.dev GitHub App${appUrl ? ` (<a href="${esc(appUrl)}">install</a>)` : ""}. The App can only read pull requests. The server reads only the state, the author and the merge date of the PRs that you upload, and your page shows counts, not repository names.</p>`,
  );
}

export function privacyPage(): string {
  return layout(
    "tokstats · privacy",
    `<h1>Privacy</h1>
<p class="lead">Draft, December 2026. tokstats.dev is a small open-source service run by one person.</p>
<h2>What the service keeps</h2>
<ul>
<li>Your GitHub user id and login, from the link check. Also the id and login of each other GitHub account that you add with <code>tokstats logins add</code>. Your page does not show these other logins.</li>
<li>The day rows that your CLI uploads (see the home page). No prompts, code, file paths or project names.</li>
<li>The URLs of your PRs and their state on GitHub (open, merged, closed, author). The URLs include the names of the repositories, also private ones. Your page shows only counts.</li>
<li>A hash of each host token. The server cannot read the token itself.</li>
</ul>
<h2>Who can see it</h2>
<p>Nobody, until you run <code>tokstats publish</code>. Then your page, your card and your profile JSON are public. <code>tokstats publish --private</code> makes them private again.</p>
<h2>Delete</h2>
<p><code>tokstats unlink --delete</code> deletes your user, your other logins, your tokens, your day rows and your PRs from the server at once. Your local archive on your computer stays.</p>
<h2>Third parties</h2>
<p>The service runs on Cloudflare Workers and Cloudflare D1. It calls the GitHub API to check gists and PRs. It has no ads, no trackers and no analytics.</p>
<h2>The GitHub App</h2>
<p>The tokstats.dev GitHub App can read pull requests, GitHub Actions runs and the members of an organization. It cannot read code or change anything. When an account or organization installs it, the server uses it for two things:</p>
<ul><li>The PRs that users of tokstats upload: the state, the author, the merge date, the size and the layers. The server reads the file paths to find the layers, but it does not keep them.</li>
<li>Teams: when an admin of the organization sets up a team (<code>tokstats team setup</code>), the server reads the merged and open PRs of the organization each hour or week. It keeps counts for each week (also the merged PRs, review counts, review status and lines of each login, the PRs of others that each login approved, and the merged PRs of each repository), the open PRs that wait for a review (link, repository, age and the requested reviewers), and the Slack webhook URL (encrypted). For the prod deploys, it keeps the repository names, their deploy workflows, and the ID and time of each successful prod run. It reads review comments only to find AI reviews, and does not keep them. It never keeps PR titles, descriptions, comments, file paths or code. The database is Cloudflare D1 in Eastern Europe. The member list tells the server who is an admin.</li></ul>
<p>The team page (<code>/t/ORG</code>) asks you to sign in with GitHub, and shows only to members of the organization. The server uses the GitHub sign-in one time to learn your login, and does not keep the GitHub token. A cookie keeps you signed in for 30 days; <a href="/auth/logout">sign out</a> deletes it.</p>
<p>Uninstall the App on GitHub at any time. <code>tokstats team remove ORG</code> deletes the data of a team.</p>
<h2>Contact</h2>
<p>Open an issue on <a href="${REPO}/issues">GitHub</a>.</p>`,
  );
}

export function appPage(kind: "installed" | "requested" | "unknown", account: string | null, appUrl: string | null): string {
  const body =
    kind === "installed"
      ? `<h1>GitHub App installed</h1>
<p class="lead">tokstats.dev can now read the pull requests of <b>${esc(account ?? "")}</b>. The server checks your PRs there again in the next minutes, and your page then counts the merged ones.</p>
<p>Install the App on more accounts or organizations${appUrl ? ` <a href="${esc(appUrl)}">here</a>` : ""}. <code>tokstats account</code> shows the PRs that the server still cannot read.</p>`
      : kind === "requested"
        ? `<h1>Request sent</h1>
<p class="lead">An owner of the organization must approve the tokstats.dev GitHub App. GitHub tells the owners about your request.</p>`
        : `<h1>Unknown installation</h1>
<p class="lead">tokstats.dev does not know this installation of its GitHub App.</p>`;
  return layout("tokstats · GitHub App", body);
}

export function notFoundPage(): string {
  return layout("tokstats · not found", `<h1>Not found</h1><p class="lead">There is no public page here.</p>`);
}

const LAYER_NAMES: Record<string, string> = {
  backend: "Backend code",
  api: "API",
  ui: "UI",
  tests: "Tests",
  infrastructure: "Infrastructure and CI",
  database: "Database and migrations",
  auth: "Auth and security",
  mobile: "Mobile",
  docs: "Docs",
  config: "Config",
};

function pct(n: number, of: number): string {
  return of ? `${Math.round((100 * n) / of)}%` : "0%";
}

// "How this person works": facts from GitHub about the merged PRs. It shows
// all facts, also the ones that make the work look smaller. It does not show
// reviews: AI reviews many PRs now, so a review count says little.
export function workSection(w: Work | undefined, merged: number): string {
  if (!w || !w.prs_with_facts) return "";
  const n = w.prs_with_facts;
  const v = `<span class="label v">verified on GitHub</span>`;
  const sizes: [string, number][] = [
    ["under 10 lines", w.sizes.tiny],
    ["10–99", w.sizes.small],
    ["100–499", w.sizes.medium],
    ["500–1,999", w.sizes.large],
    ["2,000 or more", w.sizes.huge],
  ];
  const rows: [string, string][] = [
    ["Size of a merged PR (median)", `${fmtN(w.lines.median)} lines, ${fmtN(w.files.median)} files`],
    ["90% of merged PRs are smaller than", `${fmtN(w.lines.p90)} lines, ${fmtN(w.files.p90)} files`],
    ["Cross-cutting PRs (3 or more code layers)", `${fmtN(w.cross_cutting)} (${pct(w.cross_cutting, n)})`],
    ["PRs that change tests", `${fmtN(w.with_tests)} (${pct(w.with_tests, n)})`],
    ["Repositories with merged PRs", fmtN(w.repositories.total)],
  ];
  // A row about a period longer than the data says nothing, so it shows only
  // when the merged PRs cover that period.
  const covered = w.period?.months ?? 0;
  if (covered >= 12) rows.push(["Repositories with merged PRs over 12 months", `${fmtN(w.repositories.over_12_months)} of ${fmtN(w.repositories.total)}`]);
  if (covered >= 6) rows.push(["Repositories with merged PRs over 6 months", `${fmtN(w.repositories.over_6_months)} of ${fmtN(w.repositories.total)}`]);
  const max = Math.max(1, ...sizes.map(([, c]) => c));
  return `<h2>How this person works</h2>
<p class="lead">Facts from GitHub about ${fmtN(n)}${n < merged ? ` of ${fmtN(merged)}` : ""} merged PRs${w.period?.from ? `, merged from ${esc(w.period.from)} to ${esc(w.period.to ?? "")}` : ""}. tokstats knows a PR from the Claude Code session that made it. Generated files (lock files, snapshots, vendored code) do not count.</p>
<table><tr><th>Fact</th><th class="n">Value</th><th>Source</th></tr>
${rows.map(([k, val]) => `<tr><td>${esc(k)}</td><td class="n">${esc(val)}</td><td>${v}</td></tr>`).join("\n")}
</table>
<h2>Size of merged PRs</h2>
<table><tr><th>Lines changed</th><th class="n">PRs</th><th></th></tr>
${sizes.map(([k, c]) => `<tr><td>${esc(k)}</td><td class="n">${fmtN(c)} (${pct(c, n)})</td><td style="width:45%"><div class="bar" style="width:${Math.round((100 * c) / max)}%"></div></td></tr>`).join("\n")}
</table>
<h2>Layers that the merged PRs change</h2>
<table><tr><th>Layer</th><th class="n">PRs</th><th></th></tr>
${w.layers.map(([k, c]) => `<tr><td>${esc(LAYER_NAMES[k] ?? k)}</td><td class="n">${fmtN(c)} (${pct(c, n)})</td><td style="width:45%"><div class="bar" style="width:${Math.round((100 * c) / n)}%"></div></td></tr>`).join("\n")}
</table>
<p class="lead">A PR can change more than one layer. The server sorts the file paths into layers and does not keep the paths.</p>`;
}

export function profilePage(p: Profile, origin: string): string {
  const o = p.outcomes;
  const a = p.activity;
  const t = p.tokens;
  const v = `<span class="label v">verified on GitHub</span>`;
  const s = `<span class="label">self-reported</span>`;
  const rows: [string, string, string][] = [
    ["Merged PRs", fmtN(o.merged_prs_verified), v],
    ["Repositories with a merged PR", fmtN(o.merged_pr_repositories), v],
    ["PRs worked on", fmtN(o.prs), s],
    ["Commits", fmtN(o.commits), s],
    ["Lines added / removed (edit tools)", `${fmtN(o.lines_added)} / ${fmtN(o.lines_removed)}`, s],
    ["Active days", fmtN(a.active_days), s],
    ["Longest streak", `${a.longest_streak_days} days`, s],
    ["Active hours", fmtN(a.active_hours), s],
    ["Sessions", fmtN(a.sessions), s],
    ["Prompts", fmtN(a.prompts), s],
    ["Tokens", (t.approx ? "~" : "") + shortTokens(t.total), s],
  ];
  const months = [...p.months].reverse().slice(0, 12);
  const card = `${origin}/u/${encodeURIComponent(p.login)}/card.svg`;
  const page = `${origin}/u/${encodeURIComponent(p.login)}`;
  return layout(
    `${p.login} · tokstats`,
    `<h1>${esc(p.login)}</h1>
<p class="lead">AI coding with Claude Code · <a href="https://github.com/${esc(p.login)}">github.com/${esc(p.login)}</a> · updated ${esc(p.updated.slice(0, 10))}</p>
<div class="card">${renderCard(p)}</div>
${caseSection(p.cases)}
<h2>Outcomes and activity</h2>
<table><tr><th>Metric</th><th class="n">Value</th><th>Source</th></tr>
${rows.map(([k, val, lab]) => `<tr><td>${esc(k)}</td><td class="n">${val}</td><td>${lab}</td></tr>`).join("\n")}
</table>
${o.prs_not_readable ? `<p class="lead">${fmtN(o.prs_not_readable)} PRs are in repositories that tokstats.dev cannot read (private or deleted), so they do not count as merged. The owner of a private repository can install the tokstats.dev GitHub App to let the server read them.</p>` : ""}
${workSection(p.work, o.merged_prs_verified)}
<h2>Last 12 months</h2>
<table><tr><th>Month</th><th class="n">Active days</th><th class="n">Merged PRs</th><th class="n">Tokens</th></tr>
${months.map((m) => `<tr><td>${esc(m.month)}</td><td class="n">${m.active_days}</td><td class="n">${m.merged_prs}</td><td class="n">${shortTokens(m.tokens)}</td></tr>`).join("\n")}
</table>
<h2>Models</h2>
<table><tr><th>Model</th><th class="n">Tokens</th></tr>
${p.models.slice(0, 8).map(([m, n]) => `<tr><td><code>${esc(m)}</code></td><td class="n">${shortTokens(n)}</td></tr>`).join("\n")}
</table>
<h2>Put this card on your profile or CV</h2>
<pre>[![tokstats](${esc(card)})](${esc(page)})</pre>
<p class="lead">Tokens are counted once per API response. A "~" marks an estimate for old days that only Claude Code's stats cache still knows.</p>`,
    { description: `${p.login}: ${fmtN(o.merged_prs_verified)} merged PRs verified on GitHub, ${fmtN(a.active_days)} active days.`, image: card },
  );
}

// ---------------------------------------------------------------- team screen

export interface TeamLive {
  computed: number;
  waiting: Waiting[];
  total?: number; // open PRs from the last 30 days that wait for a review
  stale: number;
}

function barCell(n: number, max: number, width = "30%"): string {
  return `<td style="width:${width}"><div class="bar" style="width:${max ? Math.round((100 * n) / max) : 0}%"></div></td>`;
}

// The team page for the office screen: this week so far against last week,
// the flow week over week, merged PRs by person and by repo, and the PRs that
// wait for a review.
export function teamScreenPage(
  org: string,
  s: TeamSettings,
  now: TeamWeek | null,
  weeks: TeamWeek[],
  live: TeamLive | null,
  viewer: string | null = null,
  deploys?: DeployInfo,
): string {
  const title = `${org} · PRs`;
  const who = viewer ? ` · signed in as ${esc(viewer)} (<a href="/auth/logout">sign out</a>)` : "";
  if (!now || !live) {
    return layout(title, `<h1>${esc(org)}</h1><p class="lead">The first data comes within one hour. This page refreshes itself.${who}</p>`, {
      refresh: 300, wide: true, noindex: true,
    });
  }
  const full = weeks.filter((w) => w.week < now.week);
  const last = full[0];
  const updated = new Date(live.computed).toISOString().slice(11, 16);
  const tile = (what: string, big: string, sub: string, accent = false) =>
    `<div class="tile"><div class="what">${what}</div><div class="big${accent ? " accent" : ""}">${big}</div><div class="sub">${sub}</div></div>`;
  const total = live.total ?? live.waiting.length;
  const tiles = [
    tile("Merged this week", fmtN(now.merged), last ? `last week ${fmtN(last.merged)}` : "", true),
    tile("Opened this week", now.opened === null || now.opened === undefined ? "–" : fmtN(now.opened), last?.opened != null ? `last week ${fmtN(last.opened)}` : ""),
    tile("Wait for the first review", dur(now.wait_median ?? null), `median${last ? ` · last week ${dur(last.wait_median ?? null)}` : ""}`),
    tile("Waiting for a review now", fmtN(total), live.waiting[0] ? `the oldest: ${live.waiting[0].days} days` : "open for more than 1 day"),
  ];
  const trend = [now, ...full].slice(0, 9).reverse(); // oldest first, this week last
  const pctOf = (n: number, max: number) => (max ? Math.max(0.5, (100 * n) / max) : 0);
  // "7–13 Dec" -> "7–13<br>Dec"; "30 Nov–6 Dec" -> "30 Nov–<br>6 Dec"
  const label = (w: TeamWeek) => {
    if (w.week === now.week) return "this<br>week";
    const r = esc(weekRange(w.week));
    return r.includes(" ") && r.indexOf("–") > r.indexOf(" ") ? r.replace("–", "–<br>") : r.replace(" ", "<br>");
  };
  const maxCount = Math.max(1, ...trend.map((w) => Math.max(w.merged, w.opened ?? 0)));
  const flowCols = trend
    .map((w) => {
      const cur = w.week === now.week ? " now" : "";
      const tip = `${w.week === now.week ? "This week so far" : weekRange(w.week)}: ${w.opened ?? "?"} opened, ${w.merged} merged`;
      return `<div class="cc" title="${esc(tip)}"><div class="cb s1${cur}" style="height:${pctOf(w.opened ?? 0, maxCount)}%"></div>` +
        `<div class="cb s2${cur}" style="height:${pctOf(w.merged, maxCount)}%"><span class="cv">${fmtN(w.merged)}</span></div></div>`;
    })
    .join("");
  const maxWait = Math.max(0.1, ...trend.map((w) => w.wait_median ?? 0));
  const waitCols = trend
    .map((w) => {
      const v = w.wait_median ?? null;
      const cur = w.week === now.week ? " now" : "";
      return `<div class="cc" title="${esc(`${w.week === now.week ? "This week so far" : weekRange(w.week)}: median ${dur(v)}, p90 ${dur(w.wait_p90 ?? null)}`)}">` +
        `<div class="cb s2${cur}" style="height:${v === null ? 0 : pctOf(v, maxWait)}%"><span class="cv">${v === null ? "" : dur(v)}</span></div></div>`;
    })
    .join("");
  // One line for each week (its Monday), so that four charts fit in one column.
  const axis = `<div class="cx">${trend
    .map((w, i) => {
      if (w.week === now.week) return "<div>now</div>";
      const [day, month] = shortDay(w.week).split(" ");
      const newMonth = i === 0 || shortDay(trend[i - 1].week).split(" ")[1] !== month;
      return `<div>${esc(newMonth ? `${day} ${month}` : day)}</div>`;
    })
    .join("")}</div>`;
  // Review status of the merged PRs, each week as 100%: "AI review + approval" at the bottom.
  const statusCols = trend
    .map((w) => {
      const when = w.week === now.week ? "This week so far" : weekRange(w.week);
      if (!w.status) return `<div class="cc" title="${esc(`${when}: not computed yet (the hourly update adds it)`)}"></div>`;
      const n = w.status.reduce((x, y) => x + y, 0);
      const tip = `${when}: ${n} merged · ${w.status.map((v, i) => `${STATUS_LABELS[i]} ${v}${n ? ` (${Math.round((100 * v) / n)}%)` : ""}`).join(" · ")}`;
      const segs = w.status.map((v, i) => (v ? `<i style="flex:${v};background:var(--st${i})"></i>` : "")).join("");
      return `<div class="cc" title="${esc(tip)}"><div class="scol${w.week === now.week ? " now" : ""}">${segs}<span class="cv">${n ? `${Math.round((100 * w.status[0]) / n)}%` : ""}</span></div></div>`;
    })
    .join("");
  const statusLegend = `<div class="legend">${STATUS_SHORT.map((l, i) => `<span><span class="key st${i}"></span>${l}</span>`).join("")}</div>`;
  // Prod deploys per week (DORA deployment frequency), from the deploy workflows.
  let deploySection = "";
  if (deploys?.status === "no_access") {
    deploySection = `<div><h2>Prod deploys per week</h2><p class="note">The GitHub App needs the permission "Actions: read". An owner of the organization must accept it.</p></div>`;
  } else if (deploys && deploys.repos_total) {
    const maxDep = Math.max(1, ...trend.map((w) => deploys.weeks[w.week]?.deploys ?? 0));
    const depCols = trend
      .map((w) => {
        const d = deploys.weeks[w.week];
        const cur = w.week === now.week ? " now" : "";
        const tip = `${w.week === now.week ? "This week so far" : weekRange(w.week)}: ${d?.deploys ?? 0} prod deploys in ${d?.repos ?? 0} repos`;
        return `<div class="cc" title="${esc(tip)}"><div class="cb s2${cur}" style="height:${pctOf(d?.deploys ?? 0, maxDep)}%"><span class="cv">${fmtN(d?.deploys ?? 0)}</span></div></div>`;
      })
      .join("");
    const note = deploys.status === "pending"
      ? `first read: ${fmtN(deploys.repos_scanned)} of ${fmtN(deploys.repos_total)} repos so far`
      : `successful prod runs of the deploy workflows in ${fmtN(deploys.repos_with_deploys)} repos`;
    deploySection = `<div class="chart" style="flex:2"><h2>Prod deploys per week</h2><div class="legend"><span>${note}</span></div><div class="cols-chart">${depCols}</div>${axis}</div>`;
  }
  // Merged PRs by person: 4 weeks, the oldest first in the mini columns.
  const four = [now, ...full].slice(0, 4);
  const ppl = people(four).slice(0, 12);
  // A heat table: one cell for each week with the number; the color grows
  // with the number (one scale for all cells).
  const maxP = Math.max(1, ...ppl.flatMap((x) => x.weeks));
  const heat = (n: number) => (n ? Math.round(10 + (55 * n) / maxP) : 0);
  const order = [...four].reverse(); // oldest first, this week last
  const pplRows = ppl
    .map((x) => {
      const cells = [...x.weeks].reverse()
        .map((n, i) => `<td class="n hc${i === order.length - 1 ? " cur" : ""}" style="background:color-mix(in srgb,var(--accent) ${heat(n)}%,transparent)">${n ? fmtN(n) : "·"}</td>`)
        .join("");
      const lines = x.added !== null && x.removed !== null ? `${fmtN(x.added)} lines added and ${fmtN(x.removed)} removed` : `${x.lines === null ? "?" : fmtN(x.lines)} lines changed`;
      const tip = `${x.login}: ${x.total} merged PRs, ${lines} in ${four.length} weeks, ${x.lines_per_pr ?? "?"} lines per PR`;
      const st = x.status;
      const stTip = st && x.total ? ` Review status: ${st.map((v, i) => `${STATUS_LABELS[i]} ${v}`).join(", ")}.` : "";
      const apTip = ` Approved ${x.approved[0]} PRs of others manually and ${x.approved[1]} with an AI review${x.found ? `; ${x.found} reviews found something` : ""}.`;
      const bar = st && x.total ? `<div class="sbar">${st.map((v, i) => (v ? `<i style="flex:${v};background:var(--st${i})"></i>` : "")).join("")}</div>` : x.total ? "–" : "";
      const ap = x.approved[0] + x.approved[1] ? `${fmtN(x.approved[0])} <span class="rem">· ${fmtN(x.approved[1])}</span>` : "·";
      return `<tr title="${esc(tip + "." + stTip + apTip)}"><td class="name">${esc(x.login)}</td>${cells}<td class="n tot">${x.total ? fmtN(x.total) : "·"}</td><td class="n hl">${x.added !== null && x.removed !== null ? `<span class="add">+${compact(x.added)}</span> <span class="rem">−${compact(x.removed)}</span>` : x.lines === null ? "–" : compact(x.lines)}</td><td class="rs">${bar}</td><td class="n hl">${ap}</td></tr>`;
    })
    .join("");
  const heatHead = `<tr><th>Person</th>${order.map((w) => `<th class="n wk">${label(w)}</th>`).join("")}<th class="n">Total</th><th class="n">Lines</th><th class="wk">Review</th><th class="n wk">Approved<br>manual · AI</th></tr>`;
  const repos = activeRepos(now, last).slice(0, 12);
  const maxR = Math.max(1, ...repos.map((x) => Math.max(x.now, x.prev)));
  const repoRows = repos
    .map((x) => `<div class="hrow" title="${esc(`${x.repo}: ${x.now} merged this week, ${x.prev} last week`)}">` +
      `<div class="hname">${esc(x.repo)}</div><div class="htrack"><div class="hb s2" style="width:${pctOf(x.now, maxR)}%"></div><div class="hb s1" style="width:${pctOf(x.prev, maxR)}%"></div></div>` +
      `<div class="hval"><b>${fmtN(x.now)}</b> <span class="m">· ${fmtN(x.prev)}</span></div></div>`)
    .join("");
  const wl = live.waiting.slice(0, 10);
  const maxD = Math.max(1, ...wl.map((x) => x.days));
  const waitRows = wl
    .map((x) => `<div class="hrow w" title="${esc(`${x.repo}#${x.number}: open for ${x.days} days, no review yet${x.waits_for.length ? `; waits for ${x.waits_for.join(", ")}` : ""}`)}">` +
      `<div class="hname"><a href="${esc(x.url)}">${esc(x.repo)}#${x.number}</a></div><div class="htrack"><div class="hb s2" style="width:${pctOf(x.days, maxD)}%"></div></div>` +
      `<div class="hval"><b>${x.days}</b> <span class="m">days</span></div></div>`)
    .join("");
  const lastLabel = last ? esc(weekRange(last.week)) : "last week";
  const legend2 = `<div class="legend"><span><span class="key s2"></span>this week</span><span><span class="key s1"></span>${lastLabel}</span>`;
  const body = `<div class="head"><h1>${esc(org)} · PRs</h1>
<p class="lead">This week: ${esc(weekRange(now.week))} (Monday to Sunday, UTC) · updated ${updated} UTC · ${fmtN(now.repos)} repos, ${fmtN(now.people)} people${who}</p></div>
<div class="tiles">${tiles.join("")}</div>
<div class="grid">
<section class="stack"><div class="chart" style="flex:3"><h2>PRs per week</h2><div class="legend"><span><span class="key s1"></span>opened</span><span><span class="key s2"></span>merged</span><span>(this week: so far)</span></div>
<div class="cols-chart">${flowCols}</div>${axis}</div>
<div class="chart" style="flex:2.6"><h2>Review status of merged PRs</h2>${statusLegend}
<div class="cols-chart">${statusCols}</div>${axis}</div>
<div class="chart" style="flex:2"><h2>Wait for the first review</h2><div class="legend"><span>median, from open to the first AI or human review</span></div>
<div class="cols-chart">${waitCols}</div>${axis}</div>
${deploySection}
<p class="note">Weeks run Monday to Sunday (UTC), weekends included; a chart shows the Monday of each week.</p></section>
<section><h2>Merged PRs by person, ${four.length} weeks</h2>${pplRows ? `<table class="heat">${heatHead}${pplRows}</table><p class="note">PRs count for their author. Lines: added and removed, without generated files; a changed line counts as one of each. Review: the review status of their merged PRs. Approved: PRs of others that they approved, manually or with an AI review.</p>` : `<p class="lead">No merged PRs yet.</p>`}</section>
<section><h2>Most active repos</h2>${repoRows ? `${legend2}</div><div class="hrows">${repoRows}</div>` : `<p class="lead">No merged PRs yet.</p>`}</section>
<section><h2>Waiting for a review</h2>${waitRows ? `<div class="legend"><span>open PRs from the last 30 days with no review, oldest first</span></div><div class="hrows">${waitRows}</div>` : `<p class="lead">No open PR from the last 30 days waits for a review.</p>`}${live.stale ? `<p class="note" style="margin-top:1vh">${fmtN(live.stale)} open PRs are older than 30 days.</p>` : ""}</section>
</div>`;
  return layout(title, body, { refresh: 900, wide: true, noindex: true, screen: true });
}

// `app`: the GitHub App cannot read the organization (not installed, or a permission
// is missing). Then another account does not help: an owner must fix the App.
export function teamNoAccessPage(org: string, viewer: string, reason: string, app?: { installUrl: string | null }): string {
  const next = encodeURIComponent(`/t/${org}`);
  const help = app
    ? `<p>Another GitHub account does not help: an owner of ${esc(org)} on GitHub must install the GitHub App${app.installUrl ? ` (<a href="${esc(app.installUrl)}">install</a>)` : ""} or accept its permissions. The page then works in about 10 minutes.</p>`
    : `<p><a href="/auth/logout?next=${next}">Sign out</a> to sign in with another GitHub account.</p>`;
  return layout(`${org} · PRs`, `<h1>${esc(org)}</h1>
<p class="lead">You are signed in as <b>${esc(viewer)}</b>. ${esc(reason)}</p>
${help}`, { noindex: true });
}

// After sign-out. GitHub keeps the browser signed in on github.com, so a new
// sign-in at once would give the same account again without a question.
export function signedOutPage(next: string): string {
  return layout("Signed out", `<h1>Signed out</h1>
<p class="lead">You are signed out of this page.</p>
<p>GitHub keeps you signed in on github.com, so the next sign-in uses the same GitHub account. To use another account, <a href="https://github.com/logout">sign out on github.com</a> first.</p>
<p><a href="/auth/github?next=${encodeURIComponent(next)}">Sign in with GitHub</a></p>`, { noindex: true });
}

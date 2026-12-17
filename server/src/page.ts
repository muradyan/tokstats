// HTML pages: the home page, the public profile, the privacy page.

import { esc, fmtN, renderCard, shortTokens } from "./card";
import { caseSection } from "./cases";
import { Profile, Work } from "./profile";
import { TeamSettings, TeamWeek, Waiting, dayName, dur, median, pct as pctN, recognition } from "./team";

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
`;

function layout(title: string, body: string, opts: { description?: string; image?: string; refresh?: number; wide?: boolean; noindex?: boolean } = {}): string {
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
<body><main${opts.wide ? ` class="wide"` : ""}>${body}
<footer><a href="/">tokstats.dev</a> · <a href="${REPO}">source on GitHub</a> · <a href="/privacy">privacy</a></footer>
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
<p>The tokstats.dev GitHub App can read pull requests and the members of an organization. It cannot read code or change anything. When an account or organization installs it, the server uses it for two things:</p>
<ul><li>The PRs that users of tokstats upload: the state, the author, the merge date, the size and the layers. The server reads the file paths to find the layers, but it does not keep them.</li>
<li>Teams: when an admin of the organization sets up a weekly Slack post (<code>tokstats team setup</code>), the server reads the merged and open PRs of the organization each week. It keeps counts for each week, the logins for the recognition in the post, and the Slack webhook URL (encrypted). It never keeps PR titles, comments or code. The member list tells the server who is an admin.</li></ul>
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
  stale: number;
}

// The team page for the office screen: this week so far, the last weeks, the
// repos, the thanks and the waiting list. It shows no count of PRs or reviews
// for each person, and no place numbers for people.
export function teamScreenPage(org: string, s: TeamSettings, now: TeamWeek | null, weeks: TeamWeek[], live: TeamLive | null): string {
  const title = `${org} · PR checks`;
  if (!now || !live) {
    return layout(title, `<h1>${esc(org)}</h1><p class="lead">The first data comes within one hour. This page refreshes itself.</p>`, {
      refresh: 300, wide: true, noindex: true,
    });
  }
  const full = weeks.filter((w) => w.week < now.week && w.merged);
  const last = full[0];
  const base = median(full.slice(0, 4).map((w) => pctN(w.checked, w.merged)));
  const updated = new Date(live.computed).toISOString().slice(11, 16);
  const tile = (what: string, big: string, sub: string, accent = false) =>
    `<div class="tile"><div class="what">${what}</div><div class="big${accent ? " accent" : ""}">${big}</div><div class="sub">${sub}</div></div>`;
  const tiles = [
    tile("Checked before the merge", `${pctN(now.checked, now.merged)}%`,
      `of ${fmtN(now.merged)} merged PRs` + (last ? ` · last week ${pctN(last.checked, last.merged)}%` : "") + (base !== null ? ` · 4-week median ${Math.round(base)}%` : ""), true),
    tile("AI review", `${pctN(now.ai, now.merged)}%`, `human review: ${pctN(now.human, now.merged)}%`),
    tile("Risky PRs with a human review", `${fmtN(now.risky_human)} of ${fmtN(now.risky)}`, esc(s.risky.join(", "))),
    tile("Merged in &lt;10 min with no check", fmtN(now.fast_unchecked), "the number to bring down"),
  ];
  const trend = [now, ...full].slice(0, 9).reverse();
  const trendRows = trend
    .map((w) => {
      const p = pctN(w.checked, w.merged);
      return `<tr><td>${w.week === now.week ? "this week" : esc(dayName(w.week))}</td><td class="n">${fmtN(w.merged)}</td><td class="n">${p}%</td><td style="width:45%"><div class="bar" style="width:${p}%"></div></td></tr>`;
    })
    .join("");
  const repos = now.by_repo
    .filter(([, m]) => m >= 3)
    .sort((a, b) => b[2] / b[1] - a[2] / a[1] || b[1] - a[1])
    .slice(0, 12)
    .map(([r, m, c]) => `<tr><td>${esc(r.split("/")[1] ?? r)}</td><td class="n">${fmtN(m)}</td><td class="n">${pctN(c, m)}%</td><td style="width:35%"><div class="bar" style="width:${pctN(c, m)}%"></div></td></tr>`)
    .join("");
  const r = recognition(now, full);
  const thanks: string[] = [];
  for (const [k, n] of r.found) thanks.push(`<li><b>${esc(k)}</b>: a review found something in ${fmtN(n)} PR${n === 1 ? "" : "s"}</li>`);
  for (const x of r.all_checked) thanks.push(`<li><b>${esc(x.login)}</b>: all ${fmtN(x.prs)} PRs checked${x.weeks > 1 ? `, ${x.weeks} weeks in a row` : ""}</li>`);
  for (const x of r.repos) thanks.push(`<li><b>${esc(x)}</b>: all PRs checked (5 or more)</li>`);
  const waiting = live.waiting
    .map((x) => `<li><a href="${esc(x.url)}">${esc(x.repo)}#${x.number}</a> · ${x.days} day${x.days === 1 ? "" : "s"}${x.waits_for.length ? ` · waits for ${esc(x.waits_for.join(", "))}` : ""}</li>`)
    .join("");
  const body = `<h1>${esc(org)} · PR checks</h1>
<p class="lead">This week so far (from Monday ${esc(dayName(now.week))}) · updated ${updated} UTC · ${fmtN(now.merged)} PRs merged in ${fmtN(now.repos)} repos by ${fmtN(now.people)} people · open to merge: median ${dur(now.hours_median)}</p>
<div class="tiles">${tiles.join("")}</div>
<div class="cols">
<div><h2>Checked before the merge, by week</h2><table><tr><th>Week</th><th class="n">Merged</th><th class="n">Checked</th><th></th></tr>${trendRows}</table></div>
<div><h2>Repos this week (3 or more merged PRs)</h2>${repos ? `<table><tr><th>Repo</th><th class="n">Merged</th><th class="n">Checked</th><th></th></tr>${repos}</table>` : `<p class="lead">No repo has 3 merged PRs yet this week.</p>`}</div>
<div><h2>Thanks this week</h2>${thanks.length ? `<ul class="plain">${thanks.join("")}</ul>` : `<p class="lead">No recognition yet this week.</p>`}</div>
<div><h2>Waiting for a check</h2>${waiting ? `<ul class="plain">${waiting}</ul>` : `<p class="lead">No open PR from the last 30 days waits for a check.</p>`}${live.stale ? `<p class="lead">${fmtN(live.stale)} open PRs are older than 30 days.</p>` : ""}</div>
</div>
<p class="lead">A check is an AI review or a review by another person before the merge. Risky PRs change ${esc(s.risky.join(", "))}. This page shows no count of PRs or reviews for each person.</p>`;
  return layout(title, body, { refresh: 900, wide: true, noindex: true });
}

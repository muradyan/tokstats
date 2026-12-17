-- tokstats server, D1 (SQLite)

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  github_id INTEGER NOT NULL UNIQUE,
  login TEXT NOT NULL UNIQUE COLLATE NOCASE,
  public INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  profile TEXT,               -- the computed profile, JSON
  profile_updated INTEGER
);

-- Host tokens: only the SHA-256 of the token is stored.
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created INTEGER NOT NULL,
  last_used INTEGER
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);

-- One row per archive host and day, as the CLI sends it.
CREATE TABLE IF NOT EXISTS days (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  date TEXT NOT NULL,
  data TEXT NOT NULL,
  received INTEGER NOT NULL,
  PRIMARY KEY (user_id, host, date)
);

-- PRs from the uploads, with the result of the server's own GitHub check.
CREATE TABLE IF NOT EXISTS prs (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  state TEXT,                 -- NULL = not checked yet; OPEN, MERGED, CLOSED, UNKNOWN
  merged INTEGER NOT NULL DEFAULT 0,
  author TEXT,
  merged_at TEXT,
  checked INTEGER,
  PRIMARY KEY (user_id, url)
);
CREATE INDEX IF NOT EXISTS prs_check ON prs(state, checked);

CREATE TABLE IF NOT EXISTS link_codes (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  login TEXT NOT NULL,
  host TEXT NOT NULL,
  expires INTEGER NOT NULL
);

-- Other GitHub accounts of the same person, for example a work account. Each
-- one was proven with a gist, as for `tokstats link`. A merged PR of any of
-- them counts for the person. The public page does not show these logins.
CREATE TABLE IF NOT EXISTS logins (
  github_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  login TEXT NOT NULL COLLATE NOCASE,
  added INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS logins_user ON logins(user_id);

-- One-time codes of `tokstats logins add`: the other account proves itself
-- with a gist that holds the code.
CREATE TABLE IF NOT EXISTS login_codes (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  login TEXT NOT NULL,
  expires INTEGER NOT NULL
);

-- Facts of a merged PR from GitHub, one row for each PR (for all users who
-- uploaded it). Sizes leave out generated files. `layers` holds layer names
-- only (for example ["api","database","tests"]); the server never stores the
-- file paths. readable = 0: GitHub did not give the PR; try again later.
CREATE TABLE IF NOT EXISTS pr_facts (
  url TEXT PRIMARY KEY,
  readable INTEGER NOT NULL,
  additions INTEGER,
  deletions INTEGER,
  files INTEGER,
  generated_files INTEGER,
  layers TEXT,
  reviews INTEGER,
  changes_requested INTEGER,
  reviewers INTEGER,
  hours_to_merge REAL,
  merged_by_other INTEGER,
  is_private INTEGER,         -- NULL (not known yet) counts as private
  title TEXT,                 -- only for a PR in a public repository
  fetched INTEGER NOT NULL
);

-- Case studies: up to 5 merged PRs that the person selects, with their own
-- text (self-described) and the effort from the transcripts (self-reported).
CREATE TABLE IF NOT EXISTS cases (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  position INTEGER NOT NULL,
  problem TEXT NOT NULL,
  hard_part TEXT NOT NULL,
  result TEXT NOT NULL,
  effort TEXT,                -- JSON
  updated INTEGER NOT NULL,
  PRIMARY KEY (user_id, url)
);

-- Teams: a weekly Slack post and a screen page for a GitHub organization that
-- installed the App. An admin of the organization sets it up. The webhook URL is encrypted
-- with SECRETS_KEY (AES-GCM) and the API never gives it back.
CREATE TABLE IF NOT EXISTS teams (
  org TEXT PRIMARY KEY,       -- lower case
  login TEXT NOT NULL,        -- the organization name as the admin wrote it
  admin_login TEXT NOT NULL,  -- the GitHub login of the admin who set it up last
  webhook TEXT NOT NULL,       -- '' when the team has the screen only
  channel TEXT,               -- a label for people, for example #tech
  settings TEXT NOT NULL,     -- JSON (see TeamSettings in src/team.ts)
  last_post_week TEXT,        -- the Monday of the last week that was posted
  last_error TEXT,
  screen_hash TEXT,           -- sha256 of the key of the secret screen link (/t/ORG/KEY)
  live TEXT,                  -- JSON: the open PRs at the last hourly update
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);

-- The summary of one week for a team (counts, and logins for the recognition).
CREATE TABLE IF NOT EXISTS team_weeks (
  org TEXT NOT NULL,
  week TEXT NOT NULL,         -- Monday, YYYY-MM-DD (UTC)
  data TEXT NOT NULL,         -- JSON (see TeamWeek in src/team.ts)
  computed INTEGER NOT NULL,
  PRIMARY KEY (org, week)
);

-- Sign-in with GitHub for the team pages (/t/ORG). The cookie holds a random
-- token; the table holds its sha256. The server does not keep GitHub tokens.
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY,
  github_id INTEGER NOT NULL,
  login TEXT NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL
);

-- Deployment frequency (DORA): the repos of a team, their deploy workflows,
-- and the successful prod runs. The Worker also creates these tables itself
-- (ensureDeploySchema), so a deploy needs no manual schema step.
CREATE TABLE IF NOT EXISTS team_repos (
  org TEXT NOT NULL,
  repo TEXT NOT NULL,         -- owner/name
  default_branch TEXT NOT NULL,
  pushed_at INTEGER,
  workflows TEXT,             -- JSON: the deploy workflows [{id, name, path}]
  workflows_at INTEGER,
  runs_at INTEGER,            -- the last read of the runs
  PRIMARY KEY (org, repo)
);
CREATE TABLE IF NOT EXISTS team_deploys (
  org TEXT NOT NULL,
  repo TEXT NOT NULL,
  run_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (org, run_id)
);
CREATE TABLE IF NOT EXISTS team_deploy_state (
  org TEXT PRIMARY KEY,
  status TEXT NOT NULL,       -- ok, pending or no_access (the App has no "Actions: read")
  repos_at INTEGER
);

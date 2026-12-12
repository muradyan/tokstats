// Sort the file paths of a PR into layers. The server keeps only the layer
// names and the sizes; it never stores the paths.

export type Layer =
  | "database"
  | "api"
  | "ui"
  | "mobile"
  | "infrastructure"
  | "auth"
  | "backend"
  | "tests"
  | "docs"
  | "config";

// Layers of code. A PR that touches 3 or more of them is "cross-cutting".
export const CODE_LAYERS: ReadonlySet<Layer> = new Set(["database", "api", "ui", "mobile", "infrastructure", "auth", "backend"]);

const GENERATED: RegExp[] = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock|Podfile\.lock|pubspec\.lock|mix\.lock|flake\.lock|packages\.lock\.json)$/i,
  /(^|\/)(node_modules|vendor|third_party|dist|build|out|\.next|__generated__|generated|gen)\//i,
  /(^|\/)__snapshots__\//,
  /\.(snap|min\.js|min\.css|map|lock)$/i,
  /(\.pb\.go|_pb2\.pyi?|\.pb\.(h|cc)|\.g\.dart|\.freezed\.dart|\.generated\.\w+|\.gen\.\w+)$/i,
];

export function isGenerated(path: string): boolean {
  return GENERATED.some((r) => r.test(path));
}

const CODE_EXT = /\.(py|go|rs|java|kt|kts|scala|rb|php|cs|fs|c|cc|cpp|h|hpp|m|mm|swift|ts|js|mjs|cjs|ex|exs|erl|clj|hs|ml|lua|dart|zig|r|jl|sh)$/i;

// One path can be in more than one layer: `src/auth/login.test.ts` is auth and tests.
export function layersOf(path: string): Layer[] {
  const p = path.toLowerCase();
  const name = p.slice(p.lastIndexOf("/") + 1);
  const out = new Set<Layer>();
  const test =
    /(^|\/)(tests?|__tests__|specs?|e2e|testing)\//.test(p) || /([._-]test|[._-]spec|_test|test_[^/]*)\.\w+$/.test(name) || /^test_/.test(name);
  if (test) out.add("tests");
  if (/(^|\/)(migrations?|alembic|db\/migrate|schema)\//.test(p) || /\.sql$/.test(p) || /(^|\/)schema\.(prisma|rb|sql)$/.test(p))
    out.add("database");
  if (
    /(^|\/)(api|apis|routes?|controllers?|handlers?|endpoints?|resolvers?|graphql)\//.test(p) ||
    /\.(proto|graphql|gql)$/.test(p) ||
    /(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$/.test(p)
  )
    out.add("api");
  if (/\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html?)$/.test(p) || /(^|\/)(components?|pages|views|screens|ui|frontend|web)\//.test(p))
    out.add("ui");
  if (/\.(swift|kt|kts|m|mm|dart)$/.test(p) || /(^|\/)(android|ios)\//.test(p)) out.add("mobile");
  if (
    /(^|\/)(dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml|makefile|procfile|wrangler\.toml|fly\.toml|vercel\.json|netlify\.toml|serverless\.ya?ml)$/.test(p) ||
    /(^|\/)(\.github\/workflows|\.circleci|\.gitlab-ci[^/]*|terraform|infra|infrastructure|deploy|deployment|k8s|kubernetes|helm|charts|ansible|\.buildkite)(\/|$)/.test(p) ||
    /\.(tf|tfvars|hcl)$/.test(p)
  )
    out.add("infrastructure");
  if (/(^|\/|[._-])(auth|oauth|login|session|permissions?|rbac|acl|crypto|security|jwt|sso|saml)([._\/-]|$)/.test(p)) out.add("auth");
  if (/\.(md|mdx|rst|adoc|txt)$/.test(p) || /(^|\/)docs?\//.test(p)) out.add("docs");
  if (!out.size) {
    if (CODE_EXT.test(p)) out.add("backend");
    else if (/\.(json|ya?ml|toml|ini|cfg|conf|env\.example|properties|xml|gradle)$/.test(p) || name.startsWith(".")) out.add("config");
  } else if (!test && CODE_EXT.test(p) && !out.has("ui") && !out.has("mobile") && !out.has("api") && !out.has("database") && !out.has("infrastructure")) {
    out.add("backend"); // for example src/auth/session.py: auth and backend
  }
  return [...out].sort();
}

export interface PrFiles {
  path: string;
  additions: number;
  deletions: number;
}

export interface PrSize {
  additions: number;
  deletions: number;
  files: number;
  generated_files: number;
  layers: Layer[];
}

// The size of a PR without generated files, and its layers. `files` holds at
// most the first 100 files; `changedFiles` is the full count from GitHub.
export function prSize(totals: { additions: number; deletions: number; changedFiles: number }, files: PrFiles[]): PrSize {
  let add = totals.additions;
  let del = totals.deletions;
  let gen = 0;
  const layers = new Set<Layer>();
  for (const f of files) {
    if (isGenerated(f.path)) {
      gen += 1;
      add -= f.additions;
      del -= f.deletions;
      continue;
    }
    for (const l of layersOf(f.path)) layers.add(l);
  }
  return {
    additions: Math.max(0, add),
    deletions: Math.max(0, del),
    files: Math.max(0, totals.changedFiles - gen),
    generated_files: gen,
    layers: [...layers].sort(),
  };
}

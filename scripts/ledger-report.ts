// Turns the review ledger into numbers: what reviewers find, what gets accepted, and how that
// changes over time. Output stays under ~/.copilot-mcp/analysis/, next to the ledger, because
// findings quote private code and plans.
//
//   pnpm ledger export              flatten the ledger, write findings.json and pending.json
//   pnpm ledger prompt              print the instructions for classifying pending.json
//   pnpm ledger import <file>       merge classified findings into classifications.json
//   pnpm ledger report [options]    print the tables
//     --since <date>  --until <date>   limit to attempts started in that range
//     --split <date>                    compare before and after a date (a checklist change)
//   pnpm ledger findings [options]  list one repo's accepted findings (--all for every disposition)
//   Filters for report and findings: --since <date> --until <date>
//     --repo <path piece>[,...]  e.g. private/pendenz; matches worktrees and older paths too
//     --project <key>[,...]      ledger project keys
//     --remote <owner/name>[,...]  git remote, for hosts whose paths differ (or-ed with --repo)
//     --host <name>[,...]        host that ran the review; attempts without one are "macbook"
//
// Classification is done by an agent, not by keywords: run `prompt`, hand pending.json to an
// agent, then `import` its output. Findings keep their classification across exports, keyed by
// attempt id and a hash of the claim.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = join(homedir(), ".copilot-mcp");
const ATTEMPTS = join(ROOT, "ledger", "attempts");
const OUT = join(ROOT, "analysis");
const FINDINGS = join(OUT, "findings.json");
const PENDING = join(OUT, "pending.json");
const CLASSIFICATIONS = join(OUT, "classifications.json");

const CATEGORIES: Record<string, string> = {
  security:
    "authn/authz, secrets in code/logs, injection (SQL/shell/prompt), trust boundaries, privilege, SSRF, untrusted input",
  privacy: "personal data shown or sent to the wrong audience, retention, hidden data leaking",
  concurrency:
    "races, ordering between steps, locking, double processing, missing idempotency, TOCTOU, multiple writers",
  "data-integrity":
    "data loss or corruption, wrong or partial writes, non-atomic multi-step writes, migrations/backfills",
  "error-handling":
    "failure paths, retries, timeouts, wedged queues, swallowed or misleading errors, recovery after partial failure",
  "edge-case":
    "unicode/encoding, timezone/DST, empty/null, boundaries, platform differences, input validation/parsing",
  logic: "wrong behavior on the main path, wrong condition or computation, feature does not do what was intended",
  "state-cache": "stale caches, cache invalidation, client/server state drift, state not reset",
  "resource-perf": "leaks (memory, processes, handles), performance, unbounded growth, cost",
  "contract-mismatch":
    "two sides disagree (client vs server limits, API shape, schema vs code, types across a boundary)",
  "spec-drift":
    "contradicts the user's instructions, AGENTS.md, the plan, or stated requirements; scope creep",
  "ops-config": "deploy, build, env vars, config files, CI, packaging, entitlements, shell scripts, infra",
  tests: "missing or weak tests, or a verification that does not actually prove the claim",
  docs: "docs or comments wrong, stale or missing",
  "ux-ui": "UX flow, layout, visual, accessibility",
  content: "wording, copy, language, translation, non-code content quality",
  "plan-design": "architecture or plan-level design flaw that fits none of the above",
};

const IMPACTS = [
  "data-loss",
  "security-exposure",
  "privacy-exposure",
  "outage-or-wedge",
  "performance",
  "silent-failure",
  "user-visible-bug",
  "wrong-output",
  "cosmetic",
  "maintainability",
];

// Optional checklist for the implementing agent. Items are lines like `**A1. Late results.**`;
// their ids let the classifier say which item would have caught a finding. Without the file,
// findings are classified without that field.
const PITFALLS_SKILL =
  process.env.PITFALLS_SKILL ?? join(homedir(), ".agents", "skills", "pitfalls", "SKILL.md");
const PITFALLS = existsSync(PITFALLS_SKILL)
  ? [...readFileSync(PITFALLS_SKILL, "utf8").matchAll(/^\*\*([A-Z]\d+)\. /gm)].map((m) => m[1])
  : [];

type Json = Record<string, any>;

interface Attempt {
  id: string;
  host: string;
  client: string | null;
  reviewer: string;
  project: string | null;
  workdir: string | null;
  remote: string | null;
  model: string | null;
  kind: string | null;
  pass: string | null;
  episode: string | null;
  author: string | null;
  startedAt: string | null;
  execution: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  aiCredits: number | null;
  durationMs: number | null;
  triaged: boolean;
  findings: number | null;
}

interface Finding {
  key: string;
  attempt: string;
  project: string | null;
  workdir: string | null;
  model: string | null;
  kind: string | null;
  pass: string | null;
  author: string | null;
  startedAt: string | null;
  claim: string;
  note: string | null;
  reviewerSeverity: string | null;
  severity: "high" | "medium" | "low" | "none";
  disposition: string;
  category?: string;
  tag?: string;
  impact?: string;
  pitfall?: string;
}

function readJson(path: string): Json | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(OUT, { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value, null, 1) + "\n", { mode: 0o600 });
}

// Reviewers label severity in their own words; map the common ones to three levels.
function normalizeSeverity(label: string | null): Finding["severity"] {
  const s = (label ?? "").toLowerCase();
  if (/critical|blocker|p0|p1|high|major|must|important/.test(s)) return "high";
  if (/medium|p2|should|moderate/.test(s)) return "medium";
  if (/low|minor|p3|nit|nice|optional|info|pre-existing/.test(s)) return "low";
  return "none";
}

// `git@github.com:owner/name.git` and `https://github.com/owner/name` both become `owner/name`.
function normalizeRemote(url: string | null): string | null {
  if (!url) return null;
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return m ? m[1].toLowerCase() : null;
}

function findingKey(attempt: string, claim: string): string {
  return `${attempt}:${createHash("sha256").update(claim).digest("hex").slice(0, 12)}`;
}

function loadLedger(): { attempts: Attempt[]; findings: Finding[] } {
  const classified = (readJson(CLASSIFICATIONS) ?? {}) as Record<string, Json>;
  const attempts: Attempt[] = [];
  const findings: Finding[] = [];
  for (const id of existsSync(ATTEMPTS) ? readdirSync(ATTEMPTS).sort() : []) {
    const dir = join(ATTEMPTS, id);
    const start = readJson(join(dir, "start.json")) ?? {};
    const end = readJson(join(dir, "end.json")) ?? {};
    // Later triage records replace earlier ones; file names start with a timestamp.
    const triages = readdirSync(dir).filter((n) => /^triage-.*\.json$/.test(n)).sort();
    const latest = triages.length ? readJson(join(dir, triages[triages.length - 1])) : null;
    const attempt: Attempt = {
      id,
      project: start.project ?? null,
      workdir: start.workdir ?? null,
      // Hosts other than this laptop write `host`; attempts from before that field are from here.
      host: start.host ?? "macbook",
      // client is the agent that asked for the review; reviewer is the tool that did it.
      client: start.client?.name ?? null,
      reviewer: start.reviewer?.tool ?? "copilot-cli",
      remote: normalizeRemote(start.target?.remote ?? null),
      model: end.observedModel ?? start.requestedModel ?? null,
      kind: start.reviewKind ?? null,
      pass: start.pass ?? null,
      episode: start.episode ?? null,
      author: start.author?.model ?? null,
      startedAt: start.startedAt ?? null,
      execution: end.execution ?? null,
      tokensIn: end.tokens ? (end.tokens.input ?? 0) + (end.tokens.cacheRead ?? 0) : null,
      tokensOut: end.tokens?.output ?? null,
      aiCredits: end.aiCredits ?? null,
      durationMs: end.durationMs ?? null,
      triaged: latest !== null,
      findings: latest ? (latest.findings ?? []).length : null,
    };
    attempts.push(attempt);
    for (const f of latest?.findings ?? []) {
      const key = findingKey(id, f.claim);
      findings.push({
        key,
        attempt: id,
        project: attempt.project,
        workdir: attempt.workdir,
        model: attempt.model,
        kind: attempt.kind,
        pass: attempt.pass,
        author: attempt.author,
        startedAt: attempt.startedAt,
        claim: f.claim,
        note: f.note ?? null,
        reviewerSeverity: f.reviewerSeverity ?? null,
        severity: normalizeSeverity(f.reviewerSeverity ?? null),
        disposition: f.disposition,
        ...(classified[key] ?? {}),
      });
    }
  }
  return { attempts, findings };
}

function exportLedger(): void {
  const { attempts, findings } = loadLedger();
  writeJson(FINDINGS, { attempts, findings });
  const pending = findings
    .filter((f) => !f.category)
    .map((f) => ({ key: f.key, kind: f.kind, project: f.project, claim: f.claim, note: f.note }));
  writeJson(PENDING, pending);
  console.log(`${attempts.length} attempts, ${findings.length} findings, ${pending.length} not classified`);
  console.log(`wrote ${FINDINGS}`);
  if (pending.length) console.log(`wrote ${PENDING}; run \`pnpm ledger prompt\` for the instructions`);
}

function printPrompt(): void {
  console.log(`Classify review findings that a reviewer model raised against an agent's work.
Input: ${PENDING} (array of {key, kind, project, claim, note}). Read it all and classify every
item yourself by reading it, not with keyword scripts. Write a JSON array of
{"key", "category", "tag", "impact", "pitfall"} with one entry per input item, then run
\`pnpm ledger import <that file>\` in the second-opinion repo.

category, exactly one, the most specific that fits the root cause:
${Object.entries(CATEGORIES).map(([k, v]) => `- ${k}: ${v}`).join("\n")}

tag: 1 to 4 lowercase words naming a reusable root-cause pattern ("missing idempotency",
"cache key not bumped", "check-then-act race", "error swallowed"). Reuse wording across items.

impact, exactly one: ${IMPACTS.join(", ")}.`);
  if (PITFALLS.length) {
    console.log(`
pitfall: read ${PITFALLS_SKILL} and give the id of the one item whose check would most likely
have caught the finding (${PITFALLS.join(", ")}), or "none". Do not force a match.`);
  } else {
    console.log(`\nNo pitfalls checklist at ${PITFALLS_SKILL}; leave out "pitfall".`);
  }
}

function importClassified(file: string): void {
  const input = readJson(file);
  if (!Array.isArray(input)) throw new Error(`${file} is not a JSON array`);
  const classified = (readJson(CLASSIFICATIONS) ?? {}) as Record<string, Json>;
  let added = 0;
  const problems: string[] = [];
  // An entry may carry only some fields, such as a pitfall mapping for findings classified
  // earlier; it is merged into the stored record. A new record needs category and impact.
  for (const c of input) {
    const merged = { ...(classified[c.key] ?? {}), ...c };
    delete merged.key;
    if (!c.key || !(merged.category in CATEGORIES) || !IMPACTS.includes(merged.impact)) {
      problems.push(`${c.key ?? "?"}: category ${merged.category}, impact ${merged.impact}`);
      continue;
    }
    if (merged.pitfall && merged.pitfall !== "none" && !PITFALLS.includes(merged.pitfall)) {
      problems.push(
        PITFALLS.length
          ? `${c.key}: unknown pitfall ${merged.pitfall}`
          : `${c.key}: pitfall ${merged.pitfall} given, but no checklist at ${PITFALLS_SKILL}`,
      );
      continue;
    }
    classified[c.key] = {
      category: merged.category,
      tag: merged.tag ?? null,
      impact: merged.impact,
      pitfall: merged.pitfall ?? null,
    };
    added++;
  }
  writeJson(CLASSIFICATIONS, classified);
  console.log(`imported ${added}, rejected ${problems.length}`);
  for (const p of problems.slice(0, 20)) console.log(`  ${p}`);
}

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "-");
const per = (n: number, d: number) => (d ? (n / d).toFixed(1) : "-");
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

function count<T>(xs: T[], key: (x: T) => string | null | undefined): [string, number][] {
  const m = new Map<string, number>();
  for (const x of xs) {
    const k = key(x) ?? "-";
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function table(rows: (string | number)[][]): void {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  for (const r of rows) console.log("  " + r.map((c, i) => String(c).padEnd(widths[i])).join("  "));
}

function summary(label: string, attempts: Attempt[], findings: Finding[]): void {
  const reviews = attempts.filter((a) => a.triaged);
  const ids = new Set(reviews.map((a) => a.id));
  const fs = findings.filter((f) => ids.has(f.attempt));
  const accepted = fs.filter((f) => f.disposition === "accepted");
  const highAccepted = accepted.filter((f) => f.severity === "high");
  const dates = reviews.map((a) => a.startedAt ?? "").filter(Boolean).sort();
  console.log(`\n## ${label}${dates.length ? ` (${dates[0].slice(0, 10)} to ${dates[dates.length - 1].slice(0, 10)})` : ""}`);
  table([
    ["reviews", "clean", "findings", "per review", "accepted", "high accepted per review"],
    [
      reviews.length,
      reviews.filter((a) => a.findings === 0).length,
      fs.length,
      per(fs.length, reviews.length),
      pct(accepted.length, fs.length),
      per(highAccepted.length, reviews.length),
    ],
  ]);
}

// Filters shared by report and findings. --repo takes comma-separated path pieces such as
// `private/pendenz` and matches workdirs that contain one at a segment start, so a repo's
// worktrees and older checkout paths count too. --project matches ledger project keys exactly.
function select(args: string[]) {
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const since = opt("--since");
  const until = opt("--until");
  const repos = opt("--repo")?.split(",").map((r) => r.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
  const projects = opt("--project")?.split(",").map((p) => p.trim()).filter(Boolean);
  const remotes = opt("--remote")?.split(",").map((r) => r.trim().toLowerCase()).filter(Boolean);
  const hosts = opt("--host")?.split(",").map((h) => h.trim()).filter(Boolean);
  let { attempts, findings } = loadLedger();
  const inRange = (d: string | null) => !!d && (!since || d >= since) && (!until || d < until);
  const inRepo = (w: string | null) =>
    !repos || (!!w && repos.some((r) => `${w}/`.includes(`/${r}/`) || `${w}/`.includes(`/${r}-`)));
  attempts = attempts.filter(
    (a) =>
      inRange(a.startedAt) &&
      // --repo and --remote both name a repo, so an attempt counts if it matches either.
      ((!repos && !remotes) || (repos && inRepo(a.workdir)) || (remotes && remotes.includes(a.remote ?? ""))) &&
      (!projects || projects.includes(a.project ?? "")) &&
      (!hosts || hosts.includes(a.host)),
  );
  const kept = new Set(attempts.map((a) => a.id));
  findings = findings.filter((f) => kept.has(f.attempt));
  if (!attempts.length) console.log("No attempts match these filters.");
  return { attempts, findings, opt };
}

// One repo's findings as text, for an agent that writes or updates that repo's REVIEW.md.
function listFindings(args: string[]): void {
  const { attempts, findings, opt } = select(args);
  const all = args.includes("--all");
  const shown = findings.filter((f) => all || f.disposition === "accepted");
  const reviews = attempts.filter((a) => a.triaged);
  const dates = reviews.map((a) => a.startedAt ?? "").filter(Boolean).sort();
  console.log(
    `# ${shown.length} ${all ? "" : "accepted "}findings from ${reviews.length} reviews` +
      (dates.length ? `, ${dates[0].slice(0, 10)} to ${dates[dates.length - 1].slice(0, 10)}` : ""),
  );
  if (!shown.length) return;
  console.log(`Projects: ${count(attempts, (a) => a.project).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  if (!opt("--repo") && !opt("--project")) console.log("No --repo or --project given: this is every repo.");
  if (shown.some((f) => !f.category)) console.log("Some findings are not classified; run `pnpm ledger export` first.");
  const order = { high: 0, medium: 1, low: 2, none: 3 };
  for (const [category] of count(shown, (f) => f.category)) {
    console.log(`\n## ${category}`);
    const group = shown
      .filter((f) => (f.category ?? "-") === category)
      .sort((a, b) => order[a.severity] - order[b.severity] || (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
    for (const f of group) {
      const meta = [f.severity, f.startedAt?.slice(0, 10), f.kind, f.pitfall && f.pitfall !== "none" ? f.pitfall : null, all ? f.disposition : null]
        .filter(Boolean)
        .join(", ");
      console.log(`- [${meta}] ${f.claim.replace(/\s+/g, " ")}`);
      if (f.note) console.log(`  Triage: ${f.note.replace(/\s+/g, " ")}`);
    }
  }
}

// Median input (with cache reads) and output tokens, in thousands. Codex has no credits, so
// tokens are the cost measure both clients share.
function tokens(as: Attempt[]): string {
  const tin = median(as.map((a) => a.tokensIn).filter((x): x is number => x !== null));
  const tout = median(as.map((a) => a.tokensOut).filter((x): x is number => x !== null));
  return tin === null || tout === null ? "-" : `${Math.round(tin / 1000)}k/${Math.round(tout / 1000)}k`;
}

function report(args: string[]): void {
  const { attempts, findings, opt } = select(args);
  const split = opt("--split");
  const reviews = attempts.filter((a) => a.triaged);

  summary("All reviews", attempts, findings);
  if (split) {
    summary(`Before ${split}`, attempts.filter((a) => (a.startedAt ?? "") < split), findings);
    summary(`From ${split}`, attempts.filter((a) => (a.startedAt ?? "") >= split), findings);
  }

  console.log("\n## Disposition by severity");
  const sevRows: (string | number)[][] = [["severity", "n", "accepted", "deferred", "rejected"]];
  for (const s of ["high", "medium", "low", "none"]) {
    const fs = findings.filter((f) => f.severity === s);
    const d = (x: string) => pct(fs.filter((f) => f.disposition === x).length, fs.length);
    sevRows.push([s, fs.length, d("accepted"), d("deferred"), d("rejected")]);
  }
  table(sevRows);

  const classified = findings.filter((f) => f.category);
  if (classified.length < findings.length) {
    console.log(`\n${findings.length - classified.length} findings are not classified; run \`pnpm ledger export\`.`);
  }
  if (classified.length) {
    const byCategory = (fs: Finding[], title: string) => {
      console.log(`\n## ${title}`);
      const rows: (string | number)[][] = [["category", "n", "share", "high", "accepted"]];
      for (const [k, n] of count(fs, (f) => f.category)) {
        const sub = fs.filter((f) => f.category === k);
        rows.push([
          k,
          n,
          pct(n, fs.length),
          pct(sub.filter((f) => f.severity === "high").length, n),
          pct(sub.filter((f) => f.disposition === "accepted").length, n),
        ]);
      }
      table(rows);
    };
    byCategory(classified, "Categories");
    console.log("\n## Impact");
    table([["impact", "n"], ...count(classified, (f) => f.impact)]);
    const withPitfall = classified.filter((f) => f.pitfall);
    if (withPitfall.length) {
      console.log("\n## Accepted findings per pitfalls item, per review");
      const acc = withPitfall.filter((f) => f.disposition === "accepted");
      const rows: (string | number)[][] = [["item", "accepted", "per review"]];
      for (const [k, n] of count(acc, (f) => f.pitfall)) rows.push([k, n, (n / reviews.length).toFixed(2)]);
      table(rows);
    }
    console.log("\n## Most common tags (accepted)");
    table(count(classified.filter((f) => f.disposition === "accepted"), (f) => f.tag).slice(0, 20));
  }

  console.log("\n## Hosts");
  const hostRows: (string | number)[][] = [["host", "reviewer", "client", "reviews", "per review", "accepted", "high accepted per review"]];
  for (const [h] of count(reviews, (a) => a.host)) {
    const as = reviews.filter((a) => a.host === h);
    const ids = new Set(as.map((a) => a.id));
    const fs = findings.filter((f) => ids.has(f.attempt));
    hostRows.push([h, count(as, (a) => a.reviewer).map(([c]) => c).join(","), count(as, (a) => a.client).map(([c]) => c).join(","), as.length, per(fs.length, as.length),
      pct(fs.filter((f) => f.disposition === "accepted").length, fs.length),
      per(fs.filter((f) => f.disposition === "accepted" && f.severity === "high").length, as.length)]);
  }
  table(hostRows);

  console.log("\n## Reviewer models");
  const modelRows: (string | number)[][] = [
    ["model", "reviews", "per review", "accepted", "high accepted per review", "median credits", "median tokens in/out", "median min"],
  ];
  for (const [m] of count(reviews, (a) => a.model)) {
    const as = reviews.filter((a) => a.model === m);
    const ids = new Set(as.map((a) => a.id));
    const fs = findings.filter((f) => ids.has(f.attempt));
    const credits = median(as.map((a) => a.aiCredits).filter((x): x is number => x !== null));
    const minutes = median(as.map((a) => a.durationMs).filter((x): x is number => x !== null));
    modelRows.push([
      m,
      as.length,
      per(fs.length, as.length),
      pct(fs.filter((f) => f.disposition === "accepted").length, fs.length),
      per(fs.filter((f) => f.disposition === "accepted" && f.severity === "high").length, as.length),
      credits === null ? "-" : Math.round(credits),
      tokens(as),
      minutes === null ? "-" : (minutes / 60000).toFixed(1),
    ]);
  }
  table(modelRows);

  console.log("\n## Review kind and pass");
  const groupRows: (string | number)[][] = [["group", "reviews", "per review", "accepted"]];
  for (const [field, values] of [
    ["kind", ["code", "plan"]],
    ["pass", ["initial", "revision", "verification", "retry"]],
  ] as const) {
    for (const v of values) {
      const as = reviews.filter((a) => a[field] === v);
      const ids = new Set(as.map((a) => a.id));
      const fs = findings.filter((f) => ids.has(f.attempt));
      if (as.length) {
        groupRows.push([`${field}=${v}`, as.length, per(fs.length, as.length), pct(fs.filter((f) => f.disposition === "accepted").length, fs.length)]);
      }
    }
  }
  table(groupRows);
  console.log(
    "\nAccepted means the implementing agent chose to act on a finding. It is that agent's opinion, not proof the finding was right.",
  );
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "export":
    exportLedger();
    break;
  case "prompt":
    printPrompt();
    break;
  case "import":
    if (!rest[0]) throw new Error("usage: pnpm ledger import <file>");
    importClassified(rest[0]);
    break;
  case "findings":
    listFindings(rest);
    break;
  case "report":
    report(rest);
    break;
  default:
    console.log("usage: pnpm ledger export | prompt | import <file> | report [--split D] | findings [--all]; filters: --since D --until D --repo a/b,c --project k");
    process.exitCode = command ? 2 : 0;
}

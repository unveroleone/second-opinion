// What every backend adapter (Copilot, Codex, Antigravity) takes and returns, so index.ts, the
// session store and the ledger stay backend-agnostic.

export const BACKENDS = ["copilot", "codex", "agy"] as const;
export type BackendId = (typeof BACKENDS)[number];

export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

// Name recorded as start.reviewer.tool in the ledger; scripts/ledger-report.ts reads it.
export const REVIEWER_TOOL: Record<BackendId, string> = {
  copilot: "copilot-cli",
  codex: "codex-cli",
  agy: "antigravity-cli",
};

export interface CallOptions {
  prompt: string;
  workdir?: string;
  // Backend session id to resume; omit to start a new session.
  sessionId?: string;
  // Omit to let the backend pick its default.
  model?: string;
  effort?: string;
  allowTools?: string[];
  denyTools?: string[];
  // Extra directories the session may read besides workdir.
  addDirs?: string[];
  // Skip the backend's permission checks, so the session can run any command. Antigravity only.
  fullAccess?: boolean;
  // Files (images, documents) attached to the prompt.
  attachments?: string[];
  maxAiCredits?: number;
  timeoutMs?: number;
  // Extra environment variables for the spawned process (BYOK provider config).
  extraEnv?: Record<string, string>;
  // Cancels the run; the process tree is killed.
  signal?: AbortSignal;
  // Called with a short human-readable line for each notable stream event.
  onProgress?: (message: string) => void;
}

export interface TokenCounts {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

// Same meaning as TokenCounts, so the ledger report sums them alike: input excludes cached
// input. cacheWrite is null when the backend does not report it. raw keeps the CLI's figures.
export interface TurnTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number | null;
  output: number;
  raw: Record<string, number>;
}

// Copilot's usage summary from --usage-output-file. Like premiumRequests, every figure is a
// running total for the whole session, not for this turn.
export interface CopilotUsage {
  // 10^9 nano AIU make one AI credit.
  nanoAiu: number | null;
  // "complete", or "partial" / "unavailable" when some calls reported no cost.
  aiCreditsStatus: string | null;
  tokens: TokenCounts | null;
  raw: Record<string, unknown>;
}

export interface CallResult {
  // Every assistant message of the turn, joined. Can include preliminary statements.
  text: string;
  // Only the last assistant message, which is normally the actual answer.
  finalText: string;
  // Null when the backend never reported one (it failed before the session started).
  sessionId: string | null;
  model: string | null;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stderr: string;
  filesModified: string[];
  premiumRequests: number;
  // False when the backend sent no usage figure, so premiumRequests is a default, not a
  // measurement. Only Copilot reports premium requests.
  premiumRequestsReported: boolean;
  sessionError: { type: string; message: string } | null;
  // Copilot session totals. Null for other backends and when Copilot wrote no usage file.
  usage: CopilotUsage | null;
  // Token counts for this turn alone. Codex and Antigravity report per turn; Copilot reports
  // session totals in usage instead.
  turnTokens: TurnTokens | null;
  // Things the caller must see, e.g. tool calls the backend was refused.
  warnings: string[];
}

export function emptyResult(): Omit<CallResult, "exitCode" | "timedOut" | "aborted" | "stderr"> {
  return {
    text: "",
    finalText: "",
    sessionId: null,
    model: null,
    filesModified: [],
    premiumRequests: 0,
    premiumRequestsReported: false,
    sessionError: null,
    usage: null,
    turnTokens: null,
    warnings: [],
  };
}

// Keeps only numeric fields, so a changed CLI payload cannot smuggle text into the ledger.
export function numericFields(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== "object") return null;
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(value as Record<string, unknown>)) {
    if (typeof n === "number" && Number.isFinite(n)) out[key] = n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function startError(cli: string, hint: string, err: Error): Error {
  return new Error(`Failed to start the ${cli}: ${err.message}. ${hint}`);
}

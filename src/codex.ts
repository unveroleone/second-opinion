import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  emptyResult,
  numericFields,
  startError,
  type CallOptions,
  type CallResult,
  type TurnTokens,
} from "./backend.js";
import { parseJsonLine, runProcess } from "./runner.js";

// OpenAI Codex CLI backend: `codex exec --json`, resumed with `codex exec resume`.

const codexBin = () => process.env.SECOND_OPINION_CODEX_BIN ?? "codex";

// Options Codex has no read-only equivalent for. Rejected rather than dropped, so a caller never
// believes a restriction or a grant applied when it did not.
export function unsupportedCodexOptions(opts: CallOptions): string[] {
  const out: string[] = [];
  if (opts.allowTools?.length) out.push("allowTools (Codex runs read-only)");
  if (opts.denyTools?.length) out.push("denyTools");
  if (opts.addDirs?.length) out.push("addDirs (the read-only sandbox already reads the whole disk)");
  if (opts.maxAiCredits !== undefined) out.push("maxAiCredits");
  if (opts.fullAccess) out.push("fullAccess (Codex runs read-only)");
  return out;
}

export function buildCodexArgs(opts: CallOptions): string[] {
  const args = ["exec"];
  if (opts.sessionId) args.push("resume");
  args.push(
    "--json",
    "--skip-git-repo-check",
    // `exec resume` has no --sandbox flag and would otherwise inherit sandbox_mode from
    // ~/.codex/config.toml, which may be workspace-write. The config override applies to both.
    "-c", 'sandbox_mode="read-only"',
  );
  if (!opts.sessionId) args.push("--sandbox", "read-only");
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("-c", `model_reasoning_effort="${opts.effort}"`);
  for (const file of opts.attachments ?? []) args.push("--image", file);
  // Positionals after --, so a prompt that starts with "-" is never read as a flag.
  args.push("--");
  if (opts.sessionId) args.push(opts.sessionId);
  args.push(opts.prompt);
  return args;
}

/** The model in ~/.codex/config.toml, which Codex uses when none is passed. */
export function getCodexDefaultModel(): string | null {
  try {
    const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
    const config = readFileSync(join(home, "config.toml"), "utf8");
    // Top-level keys only: stop at the first [table] header.
    const top = config.split(/^\s*\[/m)[0];
    return top.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  } catch {
    return null;
  }
}

// Codex counts cached input inside input_tokens, like the OpenAI API.
function codexTokens(raw: Record<string, number> | null): TurnTokens | null {
  if (!raw || raw.input_tokens === undefined || raw.output_tokens === undefined) return null;
  const cached = raw.cached_input_tokens ?? 0;
  return {
    input: Math.max(0, raw.input_tokens - cached),
    cacheRead: cached,
    cacheWrite: null,
    output: raw.output_tokens,
    raw,
  };
}

function describeItem(item: Record<string, unknown>): string | null {
  if (item.type === "command_execution" && typeof item.command === "string") {
    return `codex: running ${item.command.slice(0, 120)}`;
  }
  if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
    return `codex: ${item.text.trim().split("\n")[0].slice(0, 120)}`;
  }
  return null;
}

export async function callCodex(opts: CallOptions): Promise<CallResult> {
  const result = emptyResult();
  const messages: string[] = [];
  const files = new Set<string>();
  // A resumed thread keeps its id; a new one reports it in the first event, before any work,
  // so a run that later times out can still be resumed.
  result.sessionId = opts.sessionId ?? null;
  // Codex's event stream names no model; record only the one asked for, so the ledger never
  // calls a guess observed.
  result.model = opts.model ?? null;

  // Codex emits "error" for transient problems (reconnecting) and may still complete the turn,
  // so only an unrecovered error counts as a failure.
  let lastError: string | null = null;
  let completed = false;

  let outcome;
  try {
    outcome = await runProcess({
      bin: codexBin(),
      args: buildCodexArgs(opts),
      cwd: opts.workdir,
      env: opts.extraEnv,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onLine: (line) => {
        const event = parseJsonLine(line);
        if (!event) return;
        const item = (event.item ?? null) as Record<string, unknown> | null;
        switch (event.type) {
          case "thread.started":
            if (typeof event.thread_id === "string") result.sessionId = event.thread_id;
            break;
          case "item.started":
            if (item && opts.onProgress) {
              const progress = describeItem(item);
              if (progress) opts.onProgress(progress);
            }
            break;
          case "item.completed":
            if (item?.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
              messages.push(item.text);
              const progress = opts.onProgress && describeItem(item);
              if (progress) opts.onProgress!(progress);
            } else if (item?.type === "file_change" && Array.isArray(item.changes)) {
              for (const change of item.changes as Record<string, unknown>[]) {
                if (typeof change.path === "string") files.add(change.path);
              }
            } else if (item?.type === "error" && typeof item.message === "string") {
              // Config and hook warnings; only the stderr tail keeps them otherwise.
              result.warnings.push(`codex: ${item.message.slice(0, 300)}`);
            }
            break;
          case "turn.completed":
            completed = true;
            result.turnTokens = codexTokens(numericFields(event.usage));
            break;
          case "turn.failed": {
            const error = (event.error ?? {}) as Record<string, unknown>;
            result.sessionError = {
              type: "turn.failed",
              message: String(error.message ?? lastError ?? "").slice(0, 2000),
            };
            break;
          }
          case "error":
            lastError = String(event.message ?? "").slice(0, 2000);
            break;
        }
      },
    });
  } catch (err) {
    throw startError(
      "Codex CLI",
      "Make sure `codex` is installed, signed in (`codex login`), and on PATH.",
      err as Error,
    );
  }

  // Assigned in the stream callback, which TypeScript's narrowing cannot see.
  const unrecovered = lastError as string | null;
  if (unrecovered !== null) {
    if (!completed && !result.sessionError) {
      result.sessionError = { type: "error", message: unrecovered };
    } else if (completed) {
      result.warnings.push(`codex recovered from: ${unrecovered.slice(0, 300)}`);
    }
  }

  return {
    ...result,
    ...outcome,
    text: messages.join("\n\n").trim(),
    finalText: messages.at(-1)?.trim() ?? "",
    filesModified: [...files],
  };
}

import {
  emptyResult,
  numericFields,
  startError,
  type CallOptions,
  type CallResult,
  type TurnTokens,
} from "./backend.js";
import { parseJsonLine, runProcess } from "./runner.js";

// Antigravity CLI backend: `agy -p --output-format stream-json`, resumed with --conversation.
// Plan mode plus --sandbox keeps it read-only; headless mode cannot ask for permission, so every
// command not on the allow list is denied and reported back. Every part of a pipeline must match.
// fullAccess drops the permission checks instead.

const agyBin = () => process.env.SECOND_OPINION_AGY_BIN ?? "agy";

// Commands a reviewer needs to look at the change. Prefix rules in agy's syntax, so arguments
// are not checked: find (-delete, -exec) and sed (w) are left out because they can write. git
// diff and git show can still write with --output; plan mode and --sandbox are the other guard.
const READ_ONLY_COMMANDS = [
  "git diff", "git log", "git show", "git status", "git blame", "git ls-files",
  "cat", "head", "tail", "ls", "wc", "rg", "grep",
].map((c) => `command(${c})`);

export function unsupportedAgyOptions(opts: CallOptions): string[] {
  const out: string[] = [];
  if (opts.attachments?.length) out.push("attachments");
  if (opts.maxAiCredits !== undefined) out.push("maxAiCredits");
  // Rejected rather than trusted: whether deny rules still hold without permission checks is
  // not documented.
  if (opts.fullAccess && opts.denyTools?.length) out.push("denyTools together with fullAccess");
  return out;
}

export function buildAgyArgs(opts: CallOptions): string[] {
  const settings = {
    permissions: {
      // allowTools and denyTools take agy rules, e.g. "command(pnpm test)".
      allow: [...READ_ONLY_COMMANDS, ...(opts.allowTools ?? [])],
      deny: opts.denyTools ?? [],
    },
  };
  // The prompt is data: a leading "/" must not run a slash command or skill. Not done with
  // --disable-slash-commands, because that flag silently turns plan mode off.
  const prompt = /^\s*\//.test(opts.prompt)
    ? `The request follows on the next line.\n${opts.prompt}`
    : opts.prompt;
  const args = [
    "-p", prompt,
    "--output-format", "stream-json",
    "--mode", "plan",
    "--sandbox",
    "--settings", JSON.stringify(settings),
  ];
  // Every command runs without a check. --sandbox does not stop writes or network access, so
  // this session can change files; plan mode only keeps the edit tools away.
  if (opts.fullAccess) args.push("--dangerously-skip-permissions");
  if (opts.sessionId) args.push("--conversation", opts.sessionId);
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  for (const dir of opts.addDirs ?? []) args.push("--add-dir", dir);
  return args;
}

/** `agy models`: one "<id>\t<label>" line per model the signed-in account offers. */
export async function listAgyModels(): Promise<{
  models: { id: string; label: string }[];
  error: string | null;
}> {
  const lines: string[] = [];
  let outcome;
  try {
    // Async with a process-group kill, so a slow `agy models` cannot stall running reviews.
    outcome = await runProcess({
      bin: agyBin(),
      args: ["models"],
      timeoutMs: 30_000,
      onLine: (line) => lines.push(line),
    });
  } catch (err) {
    return { models: [], error: (err as Error).message };
  }
  if (outcome.exitCode !== 0 || outcome.timedOut) {
    const reason = outcome.timedOut ? "timed out after 30s" : outcome.stderr || "failed";
    return { models: [], error: `agy models ${reason}` };
  }
  const models = lines
    .map((line) => line.split("\t"))
    .filter((parts) => parts.length >= 2 && parts[0].trim())
    .map(([id, label]) => ({ id: id.trim(), label: label.trim() }));
  return { models, error: null };
}

// agy reports input without the cached part (total_tokens = input + output); thinking tokens
// are part of output.
function agyTokens(raw: Record<string, number> | null): TurnTokens | null {
  if (!raw || raw.input_tokens === undefined || raw.output_tokens === undefined) return null;
  return {
    input: raw.input_tokens,
    cacheRead: raw.cache_read_tokens ?? 0,
    cacheWrite: null,
    output: raw.output_tokens,
    raw,
  };
}

export async function callAgy(opts: CallOptions): Promise<CallResult> {
  const result = emptyResult();
  result.sessionId = opts.sessionId ?? null;
  // Agent response text per step, in order.
  const steps = new Map<number, string>();
  let resultEvent: Record<string, unknown> | null = null;

  let outcome;
  try {
    outcome = await runProcess({
      bin: agyBin(),
      args: buildAgyArgs(opts),
      cwd: opts.workdir,
      env: opts.extraEnv,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onLine: (line) => {
        const event = parseJsonLine(line);
        if (!event) return;
        if (event.event === "init") {
          // Sent before any work, so a run that later times out can still be resumed.
          if (typeof event.conversation_id === "string") result.sessionId = event.conversation_id;
          const init = (event.init ?? {}) as Record<string, unknown>;
          if (typeof init.model === "string") result.model = init.model;
        } else if (event.event === "step_update") {
          const step = (event.step_update ?? {}) as Record<string, unknown>;
          const index = typeof step.step_index === "number" ? step.step_index : -1;
          if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
            steps.set(index, (steps.get(index) ?? "") + step.text_delta);
          } else if (step.state === "ACTIVE" && typeof step.step_type === "string" && opts.onProgress) {
            opts.onProgress(`agy: ${step.step_type}`);
          }
        } else if (event.event === "result") {
          resultEvent = (event.result ?? {}) as Record<string, unknown>;
        }
      },
    });
  } catch (err) {
    throw startError(
      "Antigravity CLI",
      "Make sure `agy` is installed, signed in (`agy login`), and on PATH.",
      err as Error,
    );
  }

  const final = resultEvent as Record<string, unknown> | null;
  const messages = [...steps.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text.trim())
    .filter(Boolean);
  const response = typeof final?.response === "string" ? final.response.trim() : "";

  if (final) {
    if (typeof final.conversation_id === "string") result.sessionId = final.conversation_id;
    result.turnTokens = agyTokens(numericFields(final.usage));
    const status = String(final.status ?? "");
    if (status && status !== "SUCCESS") {
      result.sessionError = {
        type: status.toLowerCase(),
        message: String(final.error ?? final.message ?? status).slice(0, 2000),
      };
    }
    if (Array.isArray(final.denied_actions) && final.denied_actions.length > 0) {
      const denied = (final.denied_actions as Record<string, unknown>[])
        .map((a) => String(a.display_name ?? a.action ?? "?"))
        .join(", ");
      const message =
        `Antigravity was refused these actions in headless mode: ${denied}. ` +
        "Put the diff or file contents into the prompt, grant a read-only command with " +
        'allowTools, e.g. "command(pnpm test)", or pass fullAccess to skip permission checks.';
      // A refused tool call can end the turn with no answer and status SUCCESS; that is a
      // failed review, not an empty one.
      if (!response && messages.length === 0 && !result.sessionError) {
        result.sessionError = { type: "permission_denied", message };
      } else {
        result.warnings.push(message);
      }
    }
  }

  return {
    ...result,
    ...outcome,
    text: response || messages.join("\n\n"),
    finalText: messages.at(-1) ?? response,
  };
}

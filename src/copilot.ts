import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyResult,
  startError,
  type CallOptions,
  type CallResult,
  type CopilotUsage,
} from "./backend.js";
import { parseJsonLine, runProcess } from "./runner.js";

// Env var names whose values must not leak into Copilot's shell and MCP subprocesses.
const SECRET_ENV_PATTERN = /KEY|TOKEN|SECRET|PASSWORD|HEADERS/i;

export type CopilotCallOptions = CallOptions;
export type CopilotCallResult = CallResult;

// Copilot grants tools one by one with allowTools instead.
export function unsupportedCopilotOptions(opts: CallOptions): string[] {
  return opts.fullAccess ? ["fullAccess (use allowTools)"] : [];
}

export function buildArgs(
  opts: CopilotCallOptions,
  sessionId: string,
  usageFile?: string,
): string[] {
  const args = [
    "-p", opts.prompt,
    "--output-format", "json",
    "--no-color",
    // Nobody can answer a question in non-interactive mode.
    "--no-ask-user",
    "--session-id", sessionId,
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--reasoning-effort", opts.effort);
  for (const tool of opts.allowTools ?? []) args.push("--allow-tool", tool);
  for (const tool of opts.denyTools ?? []) args.push("--deny-tool", tool);
  for (const dir of opts.addDirs ?? []) args.push("--add-dir", dir);
  for (const file of opts.attachments ?? []) args.push("--attachment", file);
  if (opts.maxAiCredits !== undefined) args.push("--max-ai-credits", String(opts.maxAiCredits));
  if (usageFile) args.push("--usage-output-file", usageFile);
  const secrets = Object.keys(opts.extraEnv ?? {}).filter((k) => SECRET_ENV_PATTERN.test(k));
  if (secrets.length > 0) args.push(`--secret-env-vars=${secrets.join(",")}`);
  return args;
}

function count(value: unknown): number | null {
  const n = (value as { tokenCount?: unknown } | undefined)?.tokenCount;
  return typeof n === "number" ? n : null;
}

function readUsage(path: string): CopilotUsage | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    rmSync(path, { force: true });
  }
  const details = (raw.tokenDetails ?? {}) as Record<string, unknown>;
  const input = count(details.input);
  const cacheRead = count(details.cache_read);
  const cacheWrite = count(details.cache_write);
  const output = count(details.output);
  return {
    nanoAiu: typeof raw.totalNanoAiu === "number" ? raw.totalNanoAiu : null,
    aiCreditsStatus: typeof raw.aiCreditsStatus === "string" ? raw.aiCreditsStatus : null,
    tokens:
      input === null || cacheRead === null || cacheWrite === null || output === null
        ? null
        : { input, cacheRead, cacheWrite, output },
    raw,
  };
}

function describeEvent(event: Record<string, unknown>): string | null {
  const type = String(event.type ?? "");
  const data = (event.data ?? {}) as Record<string, unknown>;
  const tool = data.toolName ?? data.name;
  if (type.startsWith("tool.") && type.endsWith("start") && typeof tool === "string") {
    return `copilot: running ${tool}`;
  }
  if (type === "assistant.message" && typeof data.content === "string" && data.content.trim()) {
    return `copilot: ${data.content.trim().split("\n")[0].slice(0, 120)}`;
  }
  return null;
}

/**
 * Runs one non-interactive Copilot CLI turn and parses its JSONL event stream.
 * The final assistant message is returned as text. New sessions get a UUID up front
 * via --session-id, so the session can be resumed even if this turn times out.
 */
export async function callCopilot(opts: CallOptions): Promise<CallResult> {
  const sessionId = opts.sessionId ?? randomUUID();
  const usageFile = join(tmpdir(), `second-opinion-usage-${randomUUID()}.json`);
  const messages: string[] = [];
  let model: string | null = null;
  let resultEvent: Record<string, unknown> | null = null;
  let sessionError: { type: string; message: string } | null = null;

  let outcome;
  try {
    outcome = await runProcess({
      bin: process.env.COPILOT_MCP_BIN ?? "copilot",
      args: buildArgs(opts, sessionId, usageFile),
      cwd: opts.workdir,
      env: opts.extraEnv,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onLine: (line) => {
        const event = parseJsonLine(line);
        if (!event) return;
        if (event.type === "assistant.message") {
          const data = event.data as Record<string, unknown> | undefined;
          if (typeof data?.content === "string" && data.content.trim()) {
            messages.push(data.content);
          }
          if (typeof data?.model === "string") {
            model = data.model;
          }
        } else if (event.type === "result") {
          resultEvent = event;
        } else if (event.type === "session.error") {
          const data = (event.data ?? {}) as Record<string, unknown>;
          sessionError = {
            type: String(data.errorType ?? "unknown"),
            message: String(data.message ?? "").slice(0, 2000),
          };
        }
        const progress = opts.onProgress && describeEvent(event);
        if (progress) opts.onProgress!(progress);
      },
    });
  } catch (err) {
    rmSync(usageFile, { force: true });
    throw startError(
      "Copilot CLI",
      "Make sure `copilot` is installed, authenticated (`copilot login`), and on PATH.",
      err as Error,
    );
  }

  const result = resultEvent as Record<string, unknown> | null;
  const usage = (result?.usage ?? {}) as Record<string, unknown>;
  const codeChanges = (usage.codeChanges ?? {}) as Record<string, unknown>;
  return {
    ...emptyResult(),
    ...outcome,
    text: messages.join("\n\n").trim(),
    finalText: messages.at(-1)?.trim() ?? "",
    sessionId: (result?.sessionId as string | undefined) ?? sessionId,
    model,
    filesModified: Array.isArray(codeChanges.filesModified)
      ? (codeChanges.filesModified as string[])
      : [],
    premiumRequests: typeof usage.premiumRequests === "number" ? usage.premiumRequests : 0,
    premiumRequestsReported: typeof usage.premiumRequests === "number",
    sessionError,
    usage: readUsage(usageFile),
  };
}

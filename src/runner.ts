import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

// Shared process handling for every backend CLI: process-group kill, timeout, cancellation and a
// bounded stderr tail. Each adapter only builds argv and parses stdout lines.

export const DEFAULT_TIMEOUT_MS = 300_000;

// Every running backend process tree, so they can be killed when the server exits.
const active = new Set<ChildProcess>();

// Children whose stdio is still open. The leader can exit on SIGTERM while a grandchild in its
// process group keeps running, so the group is signalled until close, not until exit.
const open = new WeakSet<ChildProcess>();

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || !open.has(child)) return;
  try {
    // Some CLIs are a Node loader that spawns a native binary; killing only the loader would
    // orphan the binary, so signal the whole process group.
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

export function killAll(): void {
  for (const child of active) killTree(child, "SIGKILL");
}

process.on("exit", killAll);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

export interface RunOptions {
  bin: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  // Called with every stdout line.
  onLine: (line: string) => void;
}

export interface RunOutcome {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stderr: string;
}

/**
 * Runs one CLI process to completion. Rejects only when the process cannot be started.
 * stdin is closed, so CLIs that read extra input from stdin (codex exec) start right away.
 */
export function runProcess(opts: RunOptions): Promise<RunOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.bin, opts.args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    active.add(child);
    open.add(child);

    let stderr = "";
    let timedOut = false;
    let aborted = false;

    let forceKill: NodeJS.Timeout | undefined;
    const stop = () => {
      killTree(child, "SIGTERM");
      forceKill ??= setTimeout(() => killTree(child, "SIGKILL"), 5_000);
      forceKill.unref();
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", opts.onLine);

    child.stderr!.on("data", (chunk: Buffer) => {
      // Keep the tail; long runs can write a lot of diagnostics.
      stderr = (stderr + chunk.toString()).slice(-20_000);
    });

    const cleanup = () => {
      open.delete(child);
      clearTimeout(timeout);
      clearTimeout(forceKill);
      opts.signal?.removeEventListener("abort", onAbort);
      active.delete(child);
    };

    child.on("error", (err) => {
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      cleanup();
      resolve({ exitCode: code, timedOut, aborted, stderr: stderr.trim() });
    });
  });
}

export function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

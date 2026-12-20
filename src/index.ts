import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { callAgy, listAgyModels, unsupportedAgyOptions } from "./agy.js";
import { BACKENDS, EFFORTS, type BackendId, type CallOptions, type CallResult } from "./backend.js";
import { callCodex, getCodexDefaultModel, unsupportedCodexOptions } from "./codex.js";
import { callCopilot, unsupportedCopilotOptions } from "./copilot.js";
import { DEFAULT_TIMEOUT_MS, killAll } from "./runner.js";
import {
  extractBuiltInModels,
  getCopilotDefaultModel,
  getCopilotVersion,
  getCustomModel,
  loadAnnotations,
  loadBackendDefaults,
  loadCustomModels,
} from "./models.js";
import {
  beginAttempt,
  premiumForTurn,
  recordTriage,
  usageForTurn,
  usageTotal,
  ZERO_USAGE,
} from "./ledger.js";
import {
  getSession,
  listSessions,
  putSession,
  removeSession,
  sessionBackend,
} from "./store.js";

const server = new McpServer({
  name: "second-opinion",
  version: "0.3.0",
});

// Sessions with a turn in flight; backend sessions are single-writer.
const busy = new Set<string>();

const BACKEND_NAMES: Record<BackendId, string> = {
  copilot: "Copilot",
  codex: "Codex",
  agy: "Antigravity",
};

const backendSchema = z
  .enum(BACKENDS)
  .optional()
  .describe(
    'Which CLI answers: "copilot" (GitHub Copilot CLI, the default), "codex" (OpenAI Codex CLI) ' +
      'or "agy" (Antigravity CLI). An existing session keeps the backend it was created with.',
  );

function callBackend(backend: BackendId, opts: CallOptions): Promise<CallResult> {
  switch (backend) {
    case "copilot":
      return callCopilot(opts);
    case "codex":
      return callCodex(opts);
    case "agy":
      return callAgy(opts);
  }
}

function unsupportedOptions(backend: BackendId, opts: CallOptions): string[] {
  switch (backend) {
    case "copilot":
      return unsupportedCopilotOptions(opts);
    case "codex":
      return unsupportedCodexOptions(opts);
    case "agy":
      return unsupportedAgyOptions(opts);
  }
}

function resolveWorkdir(workdir: string | undefined): string {
  const dir = workdir ?? process.cwd();
  if (!isAbsolute(dir)) {
    throw new Error(`workdir must be an absolute path, got "${dir}".`);
  }
  let real: string;
  try {
    real = realpathSync(resolve(dir));
  } catch {
    throw new Error(`workdir ${dir} does not exist.`);
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`workdir ${dir} is not a directory.`);
  }
  return real;
}

const sessionNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/,
    'session must be a stable name like "my-app:reviewer" (letters, digits, and : _ . -)',
  );

server.registerTool(
  "ask",
  {
    title: "Ask for a Second Opinion",
    description:
      "Send a prompt to a second agent: GitHub Copilot CLI by default, or the OpenAI Codex CLI " +
      "or Antigravity CLI via backend. " +
      "Each session name keeps its own conversation history inside that CLI, so later " +
      "calls with the same name continue the same conversation and can reference earlier " +
      "findings. Use a stable name per project and role, e.g. \"my-app:reviewer\". " +
      "Sessions are bound to one working directory; pass workdir as the absolute project " +
      "path. Without allowTools the session cannot modify files or run arbitrary commands " +
      "(read-only review posture). Codex always runs read-only. Antigravity cannot use its edit " +
      "tools and has a small allow list of read-only commands; allowTools adds command rules to it, and " +
      "fullAccess lifts the list so it can run any command, including ones that write. " +
      "Options a backend cannot honor are rejected. Calls on a session that already has a turn running " +
      "are rejected; sessions are single-writer. Different session names run in parallel.",
    inputSchema: {
      session: sessionNameSchema,
      prompt: z.string().min(1, "prompt must not be empty"),
      backend: backendSchema,
      model: z
        .string()
        .optional()
        .describe(
          'Model name as the backend understands it, e.g. "gpt-5.4" or a custom provider id for Copilot. Omit for the backend\'s default. Call list_models with the same backend first; it includes the user\'s cost/quality notes to weigh when choosing.',
        ),
      workdir: z
        .string()
        .optional()
        .describe(
          "Absolute path of the project the session works on. Defaults to the server's working directory.",
        ),
      timeoutMs: z
        .number()
        .int()
        .min(1_000)
        .max(1_800_000)
        .optional()
        .describe("Timeout in milliseconds (default 300000)."),
      allowTools: z
        .array(z.string())
        .optional()
        .describe(
          'Tools to grant without confirmation, e.g. ["write"] or ["shell(git:*)] for Copilot, or extra read-only command rules like ["command(pnpm test)"] for Antigravity. Not supported by Codex. Omit for a read-only session.',
        ),
      effort: z
        .enum(EFFORTS)
        .optional()
        .describe("Reasoning effort for this turn. Omit for the configured or CLI default."),
      denyTools: z
        .array(z.string())
        .optional()
        .describe(
          'Tools to deny outright; takes precedence over allowTools, e.g. ["shell(git push)"].',
        ),
      addDirs: z
        .array(z.string())
        .optional()
        .describe("Extra absolute directories the session may access besides workdir."),
      fullAccess: z
        .boolean()
        .optional()
        .describe(
          "Antigravity only: skip permission checks for this turn, so the reviewer can run any " +
            "command (pipelines, builds, tests) instead of the read-only allow list. Its sandbox " +
            "does not stop writes or network access, so only pass it when the user wants that.",
        ),
      attachments: z
        .array(z.string())
        .optional()
        .describe("Absolute paths of images or documents to attach to this prompt."),
      maxAiCredits: z
        .number()
        .positive()
        .optional()
        .describe("Cap on AI credits Copilot may spend on this turn. Copilot only."),
      reviewKind: z
        .enum(["code", "plan", "other"])
        .optional()
        .describe("What this call reviews. Recorded in the local review ledger."),
      episode: z
        .string()
        .max(200)
        .optional()
        .describe(
          'Stable id for the change under review, shared by its retries and later passes, e.g. "task-087-phase-2".',
        ),
      pass: z
        .enum(["initial", "revision", "verification", "retry"])
        .optional()
        .describe(
          "Where this call sits in the episode: first review, review of a changed revision, confirming fixes, or repeating a failed attempt.",
        ),
      author: z
        .string()
        .max(100)
        .optional()
        .describe(
          'Model that wrote the work under review, or "mixed" or "unknown". Leave out rather than guess.',
        ),
    },
    annotations: { openWorldHint: true },
  },
  async (
    {
      session, prompt, backend: requestedBackend, model, workdir, timeoutMs, allowTools, effort,
      denyTools, addDirs, fullAccess, attachments, maxAiCredits, reviewKind, episode, pass, author,
    },
    extra,
  ) => {
    const dir = resolveWorkdir(workdir);
    const existing = getSession(session);
    const backend = requestedBackend ?? (existing ? sessionBackend(existing) : "copilot");
    const backendName = BACKEND_NAMES[backend];

    if (existing && sessionBackend(existing) !== backend) {
      throw new Error(
        `Session "${session}" runs on ${sessionBackend(existing)}, not ${backend}. ` +
          "Use a different session name for this backend, or forget the session first.",
      );
    }
    const defaults = loadBackendDefaults()[backend];
    // A resumed Copilot session keeps its model by itself. Codex would switch to its configured
    // default and Antigravity does not report the model of a resumed conversation, so pin it.
    const pinnedModel = backend === "copilot" ? undefined : (existing?.model ?? undefined);
    const callOptions: CallOptions = {
      prompt,
      workdir: dir,
      sessionId: existing?.copilotSessionId,
      model: model ?? (existing ? pinnedModel : defaults?.model),
      effort: effort ?? defaults?.effort,
      allowTools,
      denyTools,
      addDirs,
      fullAccess,
      attachments,
      maxAiCredits,
      timeoutMs,
    };
    // BYOK provider config is a Copilot feature.
    if (backend === "copilot" && callOptions.model) {
      callOptions.extraEnv = getCustomModel(callOptions.model)?.env;
    }
    const unsupported = unsupportedOptions(backend, callOptions);
    if (unsupported.length > 0) {
      throw new Error(`${backendName} does not support: ${unsupported.join(", ")}.`);
    }

    if (existing && existing.workdir !== dir) {
      throw new Error(
        `Session "${session}" is bound to ${existing.workdir}, but workdir is ${dir}. ` +
          "Use a different session name for this project, or forget the session first.",
      );
    }
    if (busy.has(session)) {
      throw new Error(
        `Session "${session}" already has a turn running. Wait for it to finish, or use a ` +
          "different session name to work in parallel.",
      );
    }

    const progressToken = extra._meta?.progressToken;
    let progress = 0;
    const onProgress =
      progressToken === undefined
        ? undefined
        : (message: string) => {
            void extra
              .sendNotification({
                method: "notifications/progress",
                params: { progressToken, progress: ++progress, message },
              })
              .catch(() => {});
          };

    // A new session starts at zero; an older session that never stored a total is unknown.
    const priorPremiumTotal = existing ? (existing.premiumRequestsTotal ?? null) : 0;
    const priorUsageTotal = existing ? (existing.usageTotal ?? null) : ZERO_USAGE;

    busy.add(session);
    let attempt;
    let result;
    try {
      attempt = await beginAttempt({
        backend,
        session,
        workdir: dir,
        client: server.server.getClientVersion() ?? null,
        priorTurns: existing?.turnCount ?? 0,
        priorPremiumTotal,
        priorUsageTotal,
        copilotSessionId: existing?.copilotSessionId ?? null,
        prompt,
        // Includes the model pinned for a resumed Antigravity session.
        requestedModel: callOptions.model ?? null,
        effort: callOptions.effort ?? null,
        timeoutMs: timeoutMs ?? null,
        allowTools: allowTools ?? [],
        addDirs: addDirs ?? [],
        fullAccess: fullAccess ?? false,
        attachments: attachments ?? [],
        reviewKind: reviewKind ?? null,
        episode: episode ?? null,
        pass: pass ?? null,
        author: author ?? null,
      });
      try {
        result = await callBackend(backend, { ...callOptions, signal: extra.signal, onProgress });
      } catch (err) {
        attempt.fail(err);
        if (attempt.warning && err instanceof Error) {
          err.message += `\n(warning: ${attempt.warning})`;
        }
        throw err;
      }
      // Before anything below can throw, so failed starts stay on record.
      await attempt.finish(result);
    } finally {
      busy.delete(session);
    }

    // A turn that produced nothing and failed never started the session (bad model, auth,
    // policy); do not record it.
    // An exit 0 with a session error and no text (e.g. Antigravity refused every command) is a
    // failure too, never an empty review.
    const started =
      result.text !== "" || result.timedOut || (result.exitCode === 0 && !result.sessionError);
    if (!started) {
      // The session error first: CLIs log startup noise to stderr that would bury it.
      const detail = [
        result.sessionError ? `session error: ${result.sessionError.message}` : "",
        result.stderr ? `stderr: ${result.stderr.slice(-2000)}` : "",
        attempt.id ? `(review attempt: ${attempt.id})` : "",
        attempt.warning ? `(warning: ${attempt.warning})` : "",
      ]
        .filter(Boolean)
        .map((line) => `\n${line}`)
        .join("");
      throw new Error(`${backendName} exited with code ${result.exitCode}.${detail}`);
    }

    const sessionTotal = result.premiumRequestsReported ? result.premiumRequests : null;
    const turnPremium = premiumForTurn(sessionTotal, priorPremiumTotal);
    const turnCredits = usageForTurn(result.usage, priorUsageTotal).aiCredits;
    const turn = (existing?.turnCount ?? 0) + 1;
    const now = new Date().toISOString();
    // Codex and Antigravity name the session in their first event; without it there is
    // nothing to resume, so the next call starts fresh.
    const tracked = result.sessionId !== null;
    if (tracked) putSession({
      name: session,
      backend,
      copilotSessionId: result.sessionId!,
      workdir: dir,
      // A resumed session keeps its model unless one is passed explicitly.
      model: result.model ?? model ?? existing?.model ?? null,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: now,
      turnCount: turn,
      lastPrompt: prompt.slice(0, 200),
      premiumRequestsTotal: sessionTotal,
      usageTotal: usageTotal(result.usage),
    });

    const header = `[${backend} session "${session}" · turn ${turn}${result.model ? ` · model ${result.model}` : ""}]`;
    const parts = [header, ""];
    if (result.aborted) {
      parts.push("(cancelled; partial output follows)");
    } else if (result.timedOut) {
      parts.push(`(timed out after ${timeoutMs ?? DEFAULT_TIMEOUT_MS}ms; partial output follows)`);
    }
    if (result.text) {
      parts.push(result.text);
    } else {
      parts.push("(no text output)");
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr ? `\nstderr: ${result.stderr.slice(0, 2000)}` : "";
      parts.push(`\n(warning: exit code ${result.exitCode})${detail}`);
    }
    if (result.sessionError) {
      // Copilot can report an error and still exit 0; that must not read as a clean review.
      parts.push(`\n(warning: ${backendName} session error: ${result.sessionError.message})`);
    }
    for (const warning of result.warnings) {
      parts.push(`\n(warning: ${warning})`);
    }
    if (!tracked) {
      parts.push(
        `\n(warning: ${backendName} reported no session id; the next call with this name starts a new session)`,
      );
    }
    if (result.filesModified.length > 0) {
      parts.push(`\n(files modified: ${result.filesModified.join(", ")})`);
    }
    // On token billing the premium request count says nothing about cost, so it is only a
    // fallback when Copilot wrote no usage file.
    if (result.turnTokens) {
      const t = result.turnTokens;
      parts.push(`\n(tokens: ${t.input} in, ${t.cacheRead} cached, ${t.output} out)`);
    } else if (turnCredits !== null) {
      parts.push(`\n(AI credits: ${turnCredits})`);
    } else if (turnPremium !== null && turnPremium > 0) {
      parts.push(`\n(premium requests: ${turnPremium})`);
    } else if (turnPremium === null && sessionTotal !== null && sessionTotal > 0) {
      parts.push(`\n(premium requests: ${sessionTotal} for the whole session so far)`);
    }
    if (attempt.id) {
      parts.push(`\n(review attempt: ${attempt.id})`);
    }
    if (attempt.warning) {
      parts.push(`\n(warning: ${attempt.warning})`);
    }

    return { content: [{ type: "text" as const, text: parts.join("\n") }] };
  },
);

server.registerTool(
  "record_review_triage",
  {
    title: "Record Review Triage",
    description:
      "Record what you decided about a completed review, using the attempt id from the " +
      "ask response. List every finding with your honest disposition; pass an " +
      "empty findings list for a clean review. This is stored as your opinion, not as proof " +
      "that a finding was right or wrong. Disposition is what you chose to do, so a real " +
      "problem you decided not to fix is still deferred or rejected. Do not call it for failed " +
      "or empty attempts. Only list issues the reviewer raised: a summary such as \"all fixed\" " +
      "or \"X looks fine\" is not a finding. For plan reviews, include the plan before and " +
      "after, plus the decisions that changed. Calling again for the same attempt records a " +
      "correction that replaces the earlier record.",
    inputSchema: {
      attemptId: z.uuid(),
      findings: z.array(
        z.object({
          claim: z.string().min(1).max(2000).describe("The finding, close to the reviewer's words."),
          reviewerSeverity: z
            .string()
            .max(50)
            .optional()
            .describe("The severity label the reviewer used, unchanged. Leave out if it gave none."),
          disposition: z.enum(["accepted", "rejected", "deferred", "unknown"]),
          note: z.string().max(2000).optional().describe("Why, in one or two sentences."),
        }),
      ),
      decisionsChanged: z
        .array(z.string().min(1).max(2000))
        .optional()
        .describe("Plan reviews: each decision that changed because of the review."),
      planBefore: z.string().optional().describe("Plan reviews: the plan as it was reviewed."),
      planAfter: z.string().optional().describe("Plan reviews: the plan after the review."),
      note: z.string().max(4000).optional(),
    },
    annotations: { idempotentHint: false },
  },
  async ({ attemptId, findings, decisionsChanged, planBefore, planAfter, note }) => {
    const recorded = recordTriage({
      attemptId,
      findings,
      decisionsChanged,
      planBefore,
      planAfter,
      note,
      client: server.server.getClientVersion() ?? null,
    });
    if (!recorded) throw new Error(`Review attempt ${attemptId} is not in the ledger.`);
    const lines = [`Triage recorded for attempt ${attemptId}: ${findings.length} finding(s).`];
    if (recorded.supersedes.length > 0) {
      lines.push(`This replaces ${recorded.supersedes.length} earlier triage record(s).`);
    }
    for (const warning of recorded.warnings) lines.push(`(warning: ${warning})`);
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  },
);

server.registerTool(
  "list_sessions",
  {
    title: "List Sessions",
    description:
      "List all sessions tracked by this bridge: session name, backend, backend session id, " +
      "working directory, model, and turn count.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const sessions = listSessions();
    if (sessions.length === 0) {
      return {
        content: [{ type: "text" as const, text: "No sessions tracked yet." }],
      };
    }
    const lines = sessions.map(
      (s) =>
        `${s.name} (${sessionBackend(s)} ${s.copilotSessionId.slice(0, 8)}) · ${s.workdir} · ` +
        `model ${s.model ?? "auto"} · ${s.turnCount} turn(s) · last used ${s.lastUsedAt}` +
        (busy.has(s.name) ? " · running" : "") +
        (s.lastPrompt ? `\n  last prompt: ${s.lastPrompt.replace(/\s+/g, " ").slice(0, 120)}` : ""),
    );
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  },
);

server.registerTool(
  "forget_session",
  {
    title: "Forget Session",
    description:
      "Remove a session from the bridge's tracking so the next delegation with the same name " +
      "starts a fresh session, on any backend. The CLI's own stored session files on disk are " +
      "not deleted, only the bridge's mapping.",
    inputSchema: {
      session: sessionNameSchema,
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  },
  async ({ session }) => {
    if (busy.has(session)) {
      throw new Error(`Session "${session}" has a turn running; forget it after it finishes.`);
    }
    const removed = removeSession(session);
    return {
      content: [
        {
          type: "text" as const,
          text: removed
            ? `Session "${session}" forgotten; the next delegation starts a new session.`
            : `Session "${session}" was not tracked.`,
        },
      ],
    };
  },
);

function withNote(name: string, annotations: Record<string, string>): string {
  return annotations[name] ? `${name} — ${annotations[name]}` : name;
}

function describeDefault(backend: BackendId): string {
  const d = loadBackendDefaults()[backend];
  if (!d) return "Configured default (models.json \"defaults\"): none";
  return `Configured default (models.json "defaults"): model ${d.model ?? "CLI default"}, effort ${d.effort ?? "CLI default"}`;
}

async function otherBackendModels(backend: "codex" | "agy"): Promise<string> {
  const annotations = loadAnnotations();
  const parts: string[] = [describeDefault(backend)];
  const listed = new Set<string>();
  if (backend === "codex") {
    const fallback = getCodexDefaultModel();
    parts.push(`Codex default model (~/.codex/config.toml): ${fallback ?? "not set"}`);
    parts.push(
      "Codex has no model list command; pass any model your ChatGPT plan offers, " +
        "e.g. the names noted below.",
    );
  } else {
    const { models, error } = await listAgyModels();
    if (error) {
      parts.push(`Could not list Antigravity models: ${error}`);
    } else {
      parts.push("Antigravity models (from `agy models`; the suffix is the reasoning level):");
      for (const m of models) {
        listed.add(m.id);
        parts.push(`- ${withNote(m.id, annotations)} (${m.label})`);
      }
    }
  }
  const noted = Object.entries(annotations).filter(([name]) => !listed.has(name));
  if (noted.length > 0) {
    parts.push("");
    parts.push("Your model notes (from ~/.copilot-mcp/models.json, any backend):");
    for (const [name, note] of noted.sort(([a], [b]) => a.localeCompare(b))) {
      parts.push(`- ${name} — ${note}`);
    }
  }
  return parts.join("\n");
}

server.registerTool(
  "list_models",
  {
    title: "List Models",
    description:
      "Lists models available to ask for one backend (default copilot). For " +
      "copilot: custom models configured in " +
      "~/.copilot-mcp/models.json (BYOK providers), Copilot's persisted default model, and " +
      "the built-in model catalog of the installed Copilot CLI. Pass a listed name as the " +
      "model argument of ask. Availability of built-in models depends on the " +
      "GitHub account's plan; Copilot errors clearly if a model is not available, in which " +
      "case pick a different one. For agy: the models the signed-in Antigravity account " +
      "offers. For codex: the configured default; Codex accepts any model your ChatGPT plan has.",
    inputSchema: { backend: backendSchema },
    annotations: { readOnlyHint: true },
  },
  async ({ backend }) => {
    if (backend === "codex" || backend === "agy") {
      return { content: [{ type: "text" as const, text: await otherBackendModels(backend) }] };
    }
    const custom = loadCustomModels();
    const { models: builtIn, source } = extractBuiltInModels();
    const version = getCopilotVersion();
    const fallback = getCopilotDefaultModel();
    const annotations = loadAnnotations();

    const parts: string[] = [];

    if (custom.length > 0) {
      parts.push("Custom models (BYOK, configured in ~/.copilot-mcp/models.json):");
      for (const m of custom) {
        parts.push(`- ${m.name}${m.description ? ` — ${m.description}` : ""}`);
      }
    } else {
      parts.push(
        "Custom models: none configured. Add entries to ~/.copilot-mcp/models.json, e.g.:\n" +
          '{\n  "models": [{\n    "name": "deepseek-flash",\n    "description": "DeepSeek Flash (BYOK)",\n' +
          '    "env": {\n      "COPILOT_PROVIDER_BASE_URL": "https://api.deepseek.com/v1",\n' +
          '      "COPILOT_PROVIDER_TYPE": "openai",\n      "COPILOT_PROVIDER_API_KEY": "sk-...",\n' +
          '      "COPILOT_MODEL": "deepseek-flash"\n    }\n  }]\n}',
      );
    }

    parts.push("");
    parts.push(describeDefault("copilot"));
    parts.push(`Copilot default model: ${fallback ?? "not set (auto)"}`);

    parts.push("");
    parts.push(
      source === "fallback"
        ? "Built-in models (static list; the installed Copilot CLI could not be queried):"
        : `Built-in models (catalog of the installed Copilot CLI${version ? ` ${version}` : ""}):`,
    );
    parts.push(
      builtIn
        .map((name) => (annotations[name] ? `${name} — ${annotations[name]}` : name))
        .join(", "),
    );

    const annotatedOutside = Object.entries(annotations)
      .filter(([name]) => !builtIn.includes(name))
      .sort(([a], [b]) => a.localeCompare(b));
    if (annotatedOutside.length > 0) {
      parts.push("");
      parts.push(
        "Other models you have noted (not in the installed CLI's static catalog; " +
          "they may still work if your account offers them):",
      );
      for (const [name, note] of annotatedOutside) {
        parts.push(`- ${name} — ${note}`);
      }
    }

    parts.push(
      "\nNote: plan limits apply; if Copilot reports a model as unavailable, try another one.",
    );

    return { content: [{ type: "text" as const, text: parts.join("\n") }] };
  },
);

const transport = new StdioServerTransport();
// Claude Code closes stdin when it disconnects; do not leave Copilot runs behind.
process.stdin.on("close", () => {
  killAll();
  process.exit(0);
});
await server.connect(transport);

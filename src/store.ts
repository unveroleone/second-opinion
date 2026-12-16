import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackendId, TokenCounts } from "./backend.js";

// Copilot's running usage totals for a session, used to turn the next totals into a per-turn
// figure.
export interface UsageTotal {
  nanoAiu: number | null;
  tokens: TokenCounts | null;
}

export interface StoredSession {
  // Stable logical name given by the caller, e.g. "my-app:reviewer".
  name: string;
  // Which CLI runs the session. Missing on records from before other backends existed.
  backend?: BackendId;
  // The backend's own session id (Copilot session UUID, Codex thread id, Antigravity
  // conversation id), passed back to resume. Keeps its old name so existing files still load.
  copilotSessionId: string;
  workdir: string;
  model: string | null;
  createdAt: string;
  lastUsedAt: string;
  turnCount: number;
  lastPrompt: string;
  // Copilot reports premium requests as a running total for the whole session. The last
  // reported total turns the next total into a per-turn figure. Null when unknown.
  premiumRequestsTotal?: number | null;
  usageTotal?: UsageTotal | null;
}

interface StoreFile {
  sessions: Record<string, StoredSession>;
}

const STATE_DIR = join(homedir(), ".copilot-mcp");
const STATE_FILE = join(STATE_DIR, "sessions.json");

function load(): StoreFile {
  try {
    const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8")) as Partial<StoreFile>;
    return { sessions: parsed.sessions ?? {} };
  } catch {
    return { sessions: {} };
  }
}

function save(store: StoreFile): void {
  mkdirSync(STATE_DIR, { recursive: true });
  // Unique per write: several bridge processes can save at once.
  const tmp = `${STATE_FILE}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2));
  renameSync(tmp, STATE_FILE);
}

export function getSession(name: string): StoredSession | undefined {
  return load().sessions[name];
}

export function putSession(session: StoredSession): void {
  const store = load();
  store.sessions[session.name] = session;
  save(store);
}

export function removeSession(name: string): boolean {
  const store = load();
  const existed = name in store.sessions;
  if (existed) {
    delete store.sessions[name];
    save(store);
  }
  return existed;
}

export function listSessions(): StoredSession[] {
  return Object.values(load().sessions).sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
}

export function sessionBackend(session: StoredSession): BackendId {
  return session.backend ?? "copilot";
}

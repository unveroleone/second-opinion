# second-opinion

Let your coding agent ask another model for a second opinion: GitHub Copilot, OpenAI Codex or
Antigravity, on the subscriptions you already have.

second-opinion is a small [MCP](https://modelcontextprotocol.io) server that wraps the GitHub
Copilot CLI, the OpenAI Codex CLI and the Antigravity CLI. Claude Code, OpenCode, Codex or any
other MCP client can hand a prompt to one of them, get the answer back, and come back to the
same conversation later. Every backend runs read-only by default, which makes it a good fit for
code review, plan checks and "does this approach hold up?" questions.

```text
You:     Review my changes, then get a second opinion from Copilot.
Claude:  [calls ask with session "my-app:reviewer"]
Copilot: Two issues: the retry loop never resets its counter, and ...
You:     Fixed. Ask it to check again.
Claude:  [same session, Copilot remembers the first review]
```

## Why use it

- **A different model looks at your code.** Claude reviewing its own work tends to agree with
  itself. Copilot, Codex and Antigravity give you the view of GPT, Gemini and the other models
  your plans include.
- **Sessions persist.** Each named session keeps its history inside the CLI. A follow-up call
  can refer to earlier findings without resending the whole context.
- **Safe by default.** The reviewer cannot edit files or run arbitrary commands unless the call
  grants it explicit permission, and Codex and Antigravity are always read-only.
- **One ledger for every review.** Each call is logged locally with its findings and your triage,
  so you can see which reviewer finds what.
- **Uses your existing plans.** No extra API keys. With Copilot you can also plug in your own
  provider (DeepSeek, Ollama, Azure and others).

The quick start sets up Copilot, the default backend. Codex and Antigravity are optional; see
[Other backends](#other-backends-codex-and-antigravity).

## Quick start

You need Node.js 20+, [pnpm](https://pnpm.io), [Claude Code](https://claude.com/claude-code), and
a GitHub account with Copilot.

**1. Install and sign in to the Copilot CLI**

```bash
npm install -g @github/copilot
copilot login
```

CLI access must be enabled for your account at https://github.com/settings/copilot.

**2. Build second-opinion**

```bash
git clone https://github.com/unveroleone/second-opinion
cd second-opinion
pnpm install
pnpm build
```

**3. Register it with your client (Claude Code shown)**

```bash
claude mcp add second-opinion -s user -- node "$PWD/dist/index.js"
```

Restart Claude Code or run `/mcp` to reconnect. The `second-opinion` server should now show up in
`/context`. Then ask Claude something like:

> Use Copilot to review the diff in this repo. Use a session called `my-app:reviewer`.

To remove it again: `claude mcp remove second-opinion -s user`.

### OpenCode, Codex and other clients

The server speaks MCP over stdio, so any client that can launch a local command works. Use the
absolute path to `dist/index.js` from step 2.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.second-opinion]
command = "node"
args = ["/absolute/path/to/second-opinion/dist/index.js"]
```

OpenCode (`opencode.json`):

```json
{
  "mcp": {
    "second-opinion": {
      "type": "local",
      "command": ["node", "/absolute/path/to/second-opinion/dist/index.js"]
    }
  }
}
```

Most other clients use a generic `mcpServers` entry:

```json
{
  "mcpServers": {
    "second-opinion": {
      "command": "node",
      "args": ["/absolute/path/to/second-opinion/dist/index.js"]
    }
  }
}
```

## Requirements

- Node.js 20 or newer
- GitHub Copilot CLI 1.0.73 or newer, authenticated
- Verified against Copilot CLI 1.0.73 and 1.0.98

Set `COPILOT_MCP_BIN` in the server's environment if the `copilot` binary is not on your `PATH`.

Optional, for the other backends:

- OpenAI Codex CLI, signed in with `codex login`. Built against 0.178
- Antigravity CLI (`agy`), signed in with `agy login`

`SECOND_OPINION_CODEX_BIN` and `SECOND_OPINION_AGY_BIN` point to them if they are not on your `PATH`.

## Other backends: Codex and Antigravity

Copilot is the default. Pass `backend: "codex"` or `backend: "agy"` to `ask` to
ask the OpenAI Codex CLI or the Antigravity CLI instead, on the subscription you are signed in
with. The tools, sessions and review ledger are the same, so reviews from all three land in one
place and `pnpm ledger report` compares them.

A session keeps the backend it was created with. Calling it with another backend is an error;
use a separate session name per backend, e.g. `my-app:reviewer-codex`.

Codex always runs read-only. Antigravity cannot use its edit tools and has a short allow list
of read-only commands:

| | Codex | Antigravity |
| --- | --- | --- |
| Command | `codex exec --json`, resumed with `codex exec resume` | `agy -p --output-format stream-json`, resumed with `--conversation` |
| Read-only | `--sandbox read-only` plus `-c sandbox_mode="read-only"` on every turn, since `exec resume` has no sandbox flag and would otherwise use the mode from `~/.codex/config.toml` | `--sandbox` plus a `write_file(*)` deny rule, which blocks its edit and write tools. Plan mode is not used, because it makes the model draft a plan and ask for approval instead of answering. A prompt that starts with `/` gets a lead-in line so it cannot run a slash command |
| Commands | Any read-only command, inside the sandbox | Only an allow list: `git diff`, `git log`, `git show`, `cat`, `rg` and similar. The rules match a prefix, not the arguments, so `find` and `sed` are left out, and every part of a pipeline must match. Add more with `allowTools`, e.g. `["command(pnpm test)"]`; a rule you add there can grant a command that writes. `fullAccess` lifts the list |
| Usage | Tokens per turn | Tokens per turn |
| Not supported | `allowTools`, `denyTools`, `addDirs`, `fullAccess`, `maxAiCredits` | `attachments`, `maxAiCredits` |

Options a backend cannot honor are rejected, not ignored. Headless Antigravity cannot ask for
permission, so it refuses any command outside the allow list. When that leaves the turn without
an answer, `ask` returns an error naming the refused actions, even though agy reports success.

To let Antigravity run any command, for example a pipeline through `xargs`, a build or the
tests, pass `fullAccess: true`. That adds `--dangerously-skip-permissions` for the turn. Deny
rules still hold, so the edit tools stay blocked and `denyTools` still works, but `--sandbox`
does not stop writes or network access, so the reviewer can change files through the shell. The
flag applies to one turn and is recorded in the review ledger.

`list_models` takes the same `backend` argument. For Antigravity it lists the output of
`agy models`. Codex has no list command, so it shows the default from `~/.codex/config.toml`.

## How it works

For each call the server starts `copilot -p` with `--output-format json` and reads the JSONL
event stream. On the first call for a session name it generates a UUID and passes it to Copilot
with `--session-id`. The name-to-UUID mapping is stored in `~/.copilot-mcp/sessions.json`. Later
calls with the same name pass the UUID again, which resumes the conversation with its full
history. Because the id is assigned up front, a session whose first turn timed out can still be
resumed.

Claude's context is not shared with the reviewer, and the other way around. Only the prompt goes in
and the final answer comes out.

## Tools

| Tool | What it does |
| --- | --- |
| `ask` | Send a prompt to a named session on Copilot, Codex or Antigravity |
| `list_models` | List the models Claude can pick from, with your own notes |
| `list_sessions` | List tracked sessions with id prefix, working directory, model and turn count |
| `forget_session` | Drop a session so the next call with that name starts fresh |
| `record_review_triage` | Record what the calling agent decided about a review's findings |

### ask

| Argument | Required | Description |
| --- | --- | --- |
| `session` | yes | Stable name per project and role, e.g. `my-app:reviewer` |
| `prompt` | yes | The prompt to send |
| `backend` | no | `copilot` (default), `codex` or `agy`. An existing session keeps its backend |
| `workdir` | no | Absolute project path the session works on. Defaults to the server's working directory |
| `model` | no | Model name Copilot understands, e.g. `gpt-5.4`. Omit for Copilot's automatic pick |
| `timeoutMs` | no | Timeout in milliseconds, default 300000 |
| `allowTools` | no | Tools granted without confirmation, e.g. `["write"]` or `["shell(git:*)"]`. Omit for read-only |
| `effort` | no | Reasoning effort: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `denyTools` | no | Tools to deny outright, e.g. `["shell(git push)"]`. Takes precedence over `allowTools` |
| `addDirs` | no | Extra absolute directories the session may access |
| `fullAccess` | no | Antigravity only: skip permission checks for the turn, so it can run any command, including ones that write |
| `attachments` | no | Absolute paths of images or documents to attach to the prompt |
| `maxAiCredits` | no | Cap on AI credits Copilot may spend on the turn |
| `reviewKind` | no | What the call reviews: `code`, `plan` or `other`. Stored in the review ledger |
| `episode` | no | Stable id for the change under review, shared by its retries and later passes |
| `pass` | no | `initial`, `revision`, `verification` or `retry` |
| `author` | no | Model that wrote the reviewed work, or `mixed` or `unknown`. Stored as caller-declared |

Behavior worth knowing:

- Without `allowTools`, the session cannot modify files or run arbitrary commands. Grant tools
  explicitly when Copilot should act on the code.
- A session is bound to one working directory. `workdir` must be an absolute path to an existing
  directory, and symlinks are resolved before comparing. Calling a session with a different
  `workdir` returns an error; use a new session name or forget the old one.
- Sessions are single-writer. A call on a session that already has a turn running is rejected.
  Different session names run in parallel.
- Copilot runs with `--no-ask-user`, since nobody can answer a question in non-interactive mode.
- While a turn runs, the server sends MCP progress notifications for tool calls and messages.
- Cancelling the tool call, a timeout, or a client disconnect kills the whole Copilot process
  tree.
- The response ends with the files Copilot modified, the AI credits this turn used and the review
  attempt id. The bridge reads them from Copilot's `--usage-output-file`. Copilot reports usage
  as a running total for the session, so the bridge subtracts the previous total. Without a usage
  file it falls back to the premium request count.

### record_review_triage

Stores the calling agent's decision on each finding, keyed by the attempt id from
`ask`. A finding is `accepted`, `rejected`, `deferred` or `unknown`. An empty
`findings` list means a clean review. Plan reviews can also pass `planBefore`, `planAfter` and
`decisionsChanged`.

The record is labeled as the implementing agent's opinion. It says what the agent chose to do,
not whether the finding was correct. Calling it again for the same attempt records a correction:
the new record lists the ones it replaces in `supersedes`, so the latest record wins. A plan
review triaged without `planBefore` or `planAfter` gets a warning.

### list_models

Lists the models Claude can choose from:

- custom models from `~/.copilot-mcp/models.json`
- Copilot's default model (`COPILOT_MODEL`, else `$COPILOT_HOME/settings.json`)
- the built-in model catalog of the installed Copilot CLI

The built-in catalog is read from `copilot help config` at runtime and cached per CLI version,
so it matches the CLI on your machine. Older CLIs that ship a JS bundle are read from `app.js`.
If neither works, a static list is used and the output says so. Plan limits still apply: if
Copilot reports a model as unavailable, pick a different one.

### list_sessions

Lists every tracked session with its Copilot session id prefix, working directory, model and
turn count.

### forget_session

Removes a session from the server's tracking. The next delegation with the same name starts a
fresh Copilot session. Copilot's own session files on disk are left alone; only the mapping in
`~/.copilot-mcp/sessions.json` is removed.

## Review ledger

Every `ask` call is logged locally under `~/.copilot-mcp/ledger/attempts/<id>/`,
so you can measure what reviews find. Nothing leaves your machine.

| File | Contents |
| --- | --- |
| `start.json` | Written before Copilot launches: session, client, requested model and review target |
| `end.json` | Outcome, duration, observed model and usage. Missing means the run was interrupted |
| `prompt.txt` | The prompt |
| `response.txt`, `final.txt` | All assistant messages, and the last one on its own |
| `target.patch` | Uncommitted changes and small untracked text files at the start of the run |
| `usage.json` | Copilot's usage file: running totals for the session, per model and per agent |
| `triage-*.json` | Records from `record_review_triage` |

In `end.json`, `aiCredits` and `tokens` (input, cache read, cache write, output) are what this
attempt used, and `sessionAiCredits` is the running total for the session. `premiumRequests` and
`sessionPremiumRequests` hold the same for premium requests, which on token billing count turns,
not cost. A per-attempt figure is null when the previous total is unknown. In `start.json`, `author.model` is normalized to Copilot's model spelling
(`claude-opus-5-5` becomes `claude-opus-5.5`) and `author.declared` keeps what the caller sent.

The directory is readable only by your user. Secrets that match common token formats are redacted,
and `.env`, `.pem` and `.key` files are left out of the patch. Redaction is best effort, so treat
the ledger as private. If the ledger cannot write, the review still runs and the response carries a
warning.

### Reading the ledger

`pnpm ledger report` prints what reviews found: findings per review, accepted share by severity,
categories, reviewer models and passes. `--since`, `--until` and `--split <date>` narrow it down
or compare before and after a change, such as a new checklist for the implementing agent.

Categories come from an agent, not from keywords. `pnpm ledger export` writes the findings and
the unclassified ones to `~/.copilot-mcp/analysis/`, `pnpm ledger prompt` prints the instructions
to hand to an agent, and `pnpm ledger import <file>` stores its answers. Classifications are kept
across exports, so only new findings need one.

## Configuration

Everything lives in `~/.copilot-mcp/`, named after the project's old name, copilot-mcp. All of it
is optional.

| File | Purpose |
| --- | --- |
| `sessions.json` | Created automatically. Maps session names to Copilot session ids |
| `models.json` | Your custom models and per-model notes (see below) |

| Environment variable | Purpose |
| --- | --- |
| `COPILOT_MCP_BIN` | Path to the `copilot` binary if it is not on `PATH` |
| `COPILOT_MODEL` | Default model reported by `list_models` |
| `COPILOT_HOME` | Copilot's config directory, default `~/.copilot` |

### Custom models (bring your own provider)

Add providers to `~/.copilot-mcp/models.json`:

```json
{
  "models": [
    {
      "name": "deepseek-flash",
      "description": "DeepSeek Flash (BYOK)",
      "env": {
        "COPILOT_PROVIDER_BASE_URL": "https://api.deepseek.com/v1",
        "COPILOT_PROVIDER_TYPE": "openai",
        "COPILOT_PROVIDER_API_KEY": "sk-...",
        "COPILOT_MODEL": "deepseek-flash"
      }
    }
  ]
}
```

When the `model` argument matches a custom model name, the server injects that entry's env vars
into that one Copilot process. BYOK mode is per process, so GitHub models and custom providers
do not interfere with each other. Env vars whose names contain `KEY`, `TOKEN`, `SECRET`,
`PASSWORD` or `HEADERS` are passed to `--secret-env-vars`, so Copilot strips them from its shell
and MCP subprocesses and redacts them from output.

The file contains API keys, so restrict its permissions:

```bash
chmod 600 ~/.copilot-mcp/models.json
```

The provider variables are documented in `copilot help providers`. The example above uses an
OpenAI-compatible endpoint; OpenAI, Azure, Anthropic, Moonshot and Ollama-style endpoints work
through `COPILOT_PROVIDER_TYPE`.

### Model notes

The same file accepts an `annotations` map with a free-form note per model. `list_models`
shows these next to the models, so Claude can weigh cost and quality when it picks one:

```json
{
  "annotations": {
    "kimi-k3": "medium cost, very good",
    "gpt-luna": "good but expensive"
  },
  "models": []
}
```

Annotated names that are not in the installed CLI's static catalog are listed separately. Some
models (like `kimi-k3`) are account-level Copilot models and work even when absent from that
catalog.

### Backend defaults

The `defaults` key in `~/.copilot-mcp/models.json` sets the model and effort per backend for calls
that name none:

```json
{
  "defaults": {
    "codex": { "model": "gpt-5.4", "effort": "low" },
    "agy": { "model": "gemini-4-neon-high" }
  }
}
```

A default model applies to new sessions. A resumed session keeps the model it started with.
`list_models` shows the configured default for the backend you ask about.

## Troubleshooting

- **`spawn copilot ENOENT`**: the CLI is not on the `PATH` that Claude Code sees. Install it or
  set `COPILOT_MCP_BIN`.
- **Auth errors**: run `copilot login` in a terminal, and check that CLI access is enabled at
  https://github.com/settings/copilot.
- **`Session "..." is bound to ...`**: the session was created for another directory. Use a new session
  name, or call `forget_session` first.
- **`Session "..." already has a turn running`**: another turn on that session is still going. Wait for it or use a
  different session name.
- **Model unavailable**: your plan may not include it. Call `list_models` and pick
  another.
- **`Session "..." runs on agy, not codex`**: each session belongs to one backend. Use a new
  session name for the other backend.
- **Codex `usage limit`**: your ChatGPT plan's limit is used up. The ledger records the attempt
  with `errorClass: "quota"`.

## Development

```bash
pnpm dev        # run via tsx
pnpm typecheck  # tsc --noEmit
pnpm build      # compile to dist/
pnpm test       # end-to-end tests against a fake copilot binary
```

Issues and pull requests are welcome.

## License

[MIT](LICENSE)

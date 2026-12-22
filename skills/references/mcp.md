# MCP integration

Claw Orchestrator ships a Model Context Protocol (MCP) server (`clawo-mcp`) so any MCP-compatible host can drive its 103 tools.

This document covers:

- [How it works](#how-it-works)
  - [Progress notifications](#progress-notifications)
- [Host configuration](#host-configuration)
  - [Hermes Agent](#hermes-agent)
  - [Claude Desktop / Claude Code](#claude-desktop--claude-code)
  - [Codex CLI](#codex-cli)
  - [Cursor](#cursor)
  - [Cline (VS Code)](#cline-vs-code)
  - [Continue](#continue)
  - [Zed](#zed)
  - [Windsurf](#windsurf)
  - [Goose](#goose)
  - [Any other MCP host](#any-other-mcp-host)
- [Environment variables](#environment-variables)
- [Deployment profiles](#deployment-profiles)
- [Tool filtering](#tool-filtering)
- [Tool annotations](#tool-annotations)
- [Troubleshooting](#troubleshooting)
- [MCP vs OpenClaw plugin: when to use which](#mcp-vs-openclaw-plugin-when-to-use-which)

---

## How it works

`clawo-mcp` is a thin stdio MCP server. It reuses the same tool definitions registered by the OpenClaw plugin entry point (`src/index.ts`), so there is exactly one source of truth and zero schema drift between the OpenClaw plugin form and the MCP server form.

Tools fall into a few groups:

| Group                   | Examples                                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session lifecycle       | `session_start`, `session_send`, `session_handoff`, `session_stop`, `session_list`, `session_grep`, `session_compact`, `session_update_tools`, `session_switch_model`, `session_command`, `session_aside`, `session_rewind` |
| Messages                | `session_send_to`, `session_inbox`, `session_deliver_inbox`, `msg_send`, `msg_inbox`, `msg_who`                                                                                                                             |
| Status / introspection  | `sessions_overview`, `coding_session_status`, `coding_agents_list`, `engine_quota`, `engine_capabilities`                                                                                                                   |
| Multi-agent council     | `council_start`, `council_status`, `council_abort`, `council_inject`, `council_review`, `council_accept`, `council_reject`                                                                                                  |
| Ultraplan / ultrareview | `ultraplan_start`, `ultraplan_status`, `ultrareview_start`, `ultrareview_status`                                                                                                                                            |
| Autoloop                | `autoloop_start`, `autoloop_chat`, `autoloop_status`, `autoloop_list`, `autoloop_reset_agent`, `autoloop_rebind_role`, `autoloop_stop`, `autoloop_resume`                                                                   |
| Codex Desktop | `codex_desktop_status`, `codex_desktop_projects`, `codex_desktop_threads`, `codex_desktop_models`, `codex_desktop_import`, `codex_desktop_read`, `codex_desktop_rename`, `codex_desktop_open`, `codex_desktop_submit`, `codex_desktop_wait`, `codex_desktop_respond`, `codex_desktop_attachments`, `codex_desktop_goal`, `codex_desktop_inspect` |
| Codex specifics         | `codex_resume`, `codex_review`, `codex_goal_set`, `codex_goal_get`, `codex_goal_pause`, `codex_goal_resume`, `codex_goal_clear`                                                                                             |
| Codex app-server        | `codex_interrupt`, `codex_steer`, `codex_fork`, `codex_rollback`, `codex_models`, `codex_thread_list`                                                                                                                       |
| Claude specifics        | `claude_goal_set`, `claude_goal_status`, `claude_goal_clear`, `claude_agents_list`, `plugin_details`                                                                                                                        |
| Fan-out                 | `fanout_start`, `fanout_status`, `fanout_abort`                                                                                                                                                                             |
| Workflow & verification | `workflow_start`, `workflow_status`, `workflow_list`, `workflow_resume`, `workflow_cancel`, `workflow_steer`, `workflow_forum`, `workflow_approve`, `verify_run`                                                            |
| Ultraapp                | `ultraapp_*` (14 tools) — see [`ultraapp.md`](./ultraapp.md)                                                                                                                                                                |
| Agent teams             | `team_list`, `team_send`                                                                                                                                                                                                    |
| Maintenance             | `project_purge`                                                                                                                                                                                                             |

Full per-tool parameter documentation lives in [`tools.md`](./tools.md).

Install once:

```bash
npm install -g @enderfga/claw-orchestrator
# `clawo-mcp` is on PATH; the `clawo` CLI is also installed
```

When invoked, `clawo-mcp`:

1. Captures the plugin's registered tool schemas; handlers bind to the selected SessionManager, not a competing hidden manager.
2. Reuses an authenticated shared control server at `CLAWO_API_URL` (default `http://127.0.0.1:18796`) when present. Authentication uses `CLAWO_AUTH_TOKEN`, `OPENCLAW_SERVER_TOKEN`, or `~/.openclaw/server-token`.
3. If the default server is absent, starts one local manager with the shared HTTP control plane, so the CLI, Dashboard and MCP see the same sessions. A startup bind race rechecks the winner before any tool call. An explicit unavailable endpoint, authentication refusal or unrelated service is an error, not permission to start a shadow manager.
4. Speaks MCP over stdio; logs go to stderr. A dispatched tool call is never silently replayed on another manager after a disconnect, because its effect may already have happened.
5. Exits on stdin close, SIGTERM or SIGINT. An MCP client attached to an existing shared server does not stop that server or its sessions. A manager/server owned by the MCP process is shut down with it.

Set `CLAWO_MCP_STANDALONE=1` for the legacy isolated in-process manager with no shared HTTP discovery/binding.
This deliberate standalone mode has its own in-memory sessions and does not provide shared Dashboard visibility.
Normal MCP mode restores persisted native Desktop thread associations through the shared manager.

### Native Codex Desktop from MCP

Use the [built Desktop fork](../../README.md#source-build-this-fork), not upstream npm, for these tools. An MCP
host can run `node` with the absolute path to this checkout's built `dist/bin/mcp-server.js` and set
`CLAWO_MCP_TOOLS` to `@core,@codex-desktop`. This avoids accidentally resolving an upstream global `clawo-mcp`.

The 14 `codex_desktop_*` tools operate on the running Windows Microsoft Store Codex app via its native
`codex-app-tools` pipe; actual tasks/turns never use an independent app-server. Existing dedicated executor
configuration is reused. If absent, the first native `tools/call` automatically initializes one by default,
only after verified native pipe connection; `connect`, `listTools` and status never spawn bootstrap.

The narrow setup exception uses the Store app's bundled `resources/codex.exe` where available (no separate CLI
install) to start its own short-lived stdio app-server, create/name an empty read-only internal executor
(`approvalPolicy: 'never'`, `sandbox: 'read-only'`), unsubscribe and close unconditionally. It executes no task
or turn and repairs no config, requirements, accounts or permissions. Manual controls are
`clawo desktop bootstrap-executor [--force]`, authenticated `POST /codex-desktop/bootstrap-executor`, Dashboard
**Initialize Relay executor**, and `clawo desktop set-executor <threadId>`. `--force` does not override explicit
executor environment precedence. No new MCP tool is added: this fork has 103 total tools (89 upstream + 14 Desktop), with the Desktop tools grouped under `@codex-desktop`.

Disable automatic initialization with `CLAWO_CODEX_DESKTOP_NO_BOOTSTRAP=1` or
`CLAWO_CODEX_DESKTOP_AUTO_BOOTSTRAP=0`; a missing executor then gives `RELAY_THREAD_UNCONFIGURED`. Bootstrap
failures are errors, never a reason to borrow an unrelated thread. Pipe connection/reconnection is automatic;
no bridge installation/account pairing is required. New task threads require an exact saved-project/cwd match
unless `desktopProjectless` is explicit. Bootstrap's read-only executor does not enforce read-only native tasks.
Use the [Desktop setup and limits](./multi-engine.md#native-codex-desktop-engine-codex-desktop) and
[tool parameters](./tools.md#codex-desktop-14).

Native text/thread/project/model/quota/PR-attachment operations are genuine; native interrupt, approvals
responses, steering, rollback, goal mutations, Plan, structured output, compaction and per-session MCP reload
are not exposed. Prompt file/image paths are `prompt-file-reference`, not native images. Desktop goals are
clawo-managed, distinct from read-only native goal state. Configured Skills/plugins/MCP metadata is not proof
of active runtime state; usage unavailable from native evidence is unknown, not zero.

A `tools/call` returns the tool's result as text content blocks. A tool that throws, or a name that is not advertised, comes back as a result with `isError: true` and the message as text.

### Progress notifications

A `tools/call` for `session_send` that carries a `progressToken` in its `_meta` gets the turn as it runs: one
`notifications/progress` per event, sent before the result.

| Event                                           | `message`                                          |
| ----------------------------------------------- | -------------------------------------------------- |
| A piece of the session's reply text             | the text itself                                    |
| A tool call starting                            | `[Bash npm test]` — the tool and its main argument |
| A tool call ending                              | `[Bash done]` or `[Bash failed]`                   |
| The executor's text, on an orchestrated session | `executor: <text>`                                 |
| The executor's tool calls                       | `[executor: Edit src/a.ts]`                        |

`progress` counts the notifications (1, 2, 3, …) and there is no `total`. The text messages of the session's own
reply, joined, are its streamed text, which can hold more than the result's `output` (see
[sessions.md](./sessions.md#streaming-a-turn)). The result itself is the same as without a token. A client that
resets its request timeout on progress (the TypeScript SDK's `resetTimeoutOnProgress`) keeps a long turn alive
this way. A call without a token gets no notifications; the other tools send none.

---

## Host configuration

### Hermes Agent

Add to `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  clawo:
    command: clawo-mcp
    env:
      ANTHROPIC_API_KEY: '...'
      OPENAI_API_KEY: '...'
      GEMINI_API_KEY: '...'
    tools:
      include:
        - mcp_clawo_session_start
        - mcp_clawo_session_send
        - mcp_clawo_session_stop
        - mcp_clawo_council_start
        - mcp_clawo_council_status
        - mcp_clawo_council_review
```

Reload without restarting:

```text
/reload-mcp
```

Hermes prefixes tool names with `mcp_<server>_`. The model sees the prefixed names; you do not call them manually.

### Claude Desktop / Claude Code

`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": {
        "ANTHROPIC_API_KEY": "...",
        "OPENAI_API_KEY": "...",
        "CLAWO_MCP_TOOLS": "session_start,session_send,council_start,council_status"
      }
    }
  }
}
```

For Claude Code, run `claude mcp add clawo -- clawo-mcp` (add `-e KEY=value` for each variable), or
write the same shape under `mcpServers` in `~/.claude.json` or a per-project `.mcp.json`.

### Codex CLI

```bash
codex mcp add clawo -- clawo-mcp
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.clawo]
command = "clawo-mcp"
```

Codex then offers the tools in every local session — `codex exec`, the TUI and `codex app-server`. For a
one-off run without touching the config, pass `-c 'mcp_servers.clawo.command="clawo-mcp"'`. Each Codex
session starts its own `clawo-mcp` process, so the sessions one Codex session starts through it are not
visible from another.

### Cursor

In Cursor settings → MCP, add a server. The config file is `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": { "ANTHROPIC_API_KEY": "...", "OPENAI_API_KEY": "..." }
    }
  }
}
```

### Cline (VS Code)

VS Code command palette → `Cline: Open MCP Settings`. Add:

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": { "ANTHROPIC_API_KEY": "...", "OPENAI_API_KEY": "..." }
    }
  }
}
```

### Continue

`~/.continue/config.yaml`:

```yaml
mcpServers:
  - name: clawo
    command: clawo-mcp
    env:
      ANTHROPIC_API_KEY: '...'
      OPENAI_API_KEY: '...'
```

### Zed

`~/.config/zed/settings.json` under `context_servers`:

```json
{
  "context_servers": {
    "clawo": {
      "command": { "path": "clawo-mcp", "env": { "ANTHROPIC_API_KEY": "..." } }
    }
  }
}
```

### Windsurf

`~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": { "ANTHROPIC_API_KEY": "..." }
    }
  }
}
```

### Goose

`~/.config/goose/config.yaml`:

```yaml
extensions:
  clawo:
    type: stdio
    cmd: clawo-mcp
    envs:
      ANTHROPIC_API_KEY: '...'
```

### Any other MCP host

Anything that speaks stdio MCP will work. The minimum shape is:

```text
command: clawo-mcp
env:
  ANTHROPIC_API_KEY: "..."
```

Check your host's MCP docs for the exact key names (`command`/`cmd`, `env`/`envs`, `args`/`arguments`).

---

## Environment variables

Hosts deliberately do not forward your full shell environment to MCP subprocesses. Pass every variable your engines need explicitly under the host's `env` block.

| Variable                     | Used by                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`          | Claude Code engine                                                         |
| `OPENAI_API_KEY`             | Codex engine                                                               |
| `GEMINI_API_KEY`             | Multi-model proxy (Gemini models)                                          |
| `GATEWAY_URL`, `GATEWAY_KEY` | Routing through an OpenClaw / Anthropic-style gateway                      |
| `CLAWO_DEPLOYMENT`           | Path to the deployment JSON shared by the MCP and HTTP processes |
| `CLAWO_MCP_TOOLS`            | Optional additional per-client filter over the deployed tools |
| `CLAWO_API_URL` | Authenticated shared Claw server URL; default `http://127.0.0.1:18796`. An explicit unavailable endpoint fails rather than starting another manager. |
| `CLAWO_AUTH_TOKEN`, `OPENCLAW_SERVER_TOKEN` | Shared control-server bearer token; otherwise read `~/.openclaw/server-token`. |
| `CLAWO_MCP_STANDALONE` | `1` selects legacy isolated in-process mode, without HTTP discovery/binding. |
| `CLAWO_CODEX_DESKTOP_EXECUTOR_THREAD`, `CODEX_RELAY_ID` | Explicit dedicated native Desktop executor; may instead be configured with `clawo desktop set-executor`. |
| `CLAWO_NO_EMBEDDED_SERVER` | Plugin-specific suppression of its automatic HTTP server; not normal MCP's shared-mode selector. |

The engines themselves (`claude`, `codex`, `agy`, `grok`, `opencode`, and any ACP agent you start with `engine: 'acp'`, such as `kimi` or `dsh`) must also be installed and authenticated on the host machine — the shared manager spawns them as subprocesses, it does not bundle them. The `codex-desktop` exception needs the running Windows Codex app and its login, with a dedicated executor reused or initialized. A one-time short-lived app-server may create only an empty read-only executor using the bundled Store binary where available; it never executes tasks/turns, and no separate CLI install is needed then.

---

## Deployment profiles

Use `~/.claw-orchestrator/deployment.json` for the local deployment. To run with a different
file, set `CLAWO_DEPLOYMENT` to its absolute path on the server and in each MCP host. This is
separate from `config.json`, where `engines` holds per-engine session defaults.

```json
{
  "engines": ["claude", "codex-desktop", "agy"],
  "features": {
    "core": true,
    "messaging": true,
    "modes": true,
    "autoloop": true,
    "ultraapp": false
  }
}
```

This profile gives both MCP hosts 16 core tools, eight messaging tools, 23 mode tools,
eight Autoloop tools, seven Claude tools and 14 native Desktop tools. Antigravity CLI uses
`session_start` with `engine` set to `agy`. Keep the existing MCP host's command and arguments
and remove its `CLAWO_MCP_TOOLS` setting to offer all 76.

- `engines` is a nonempty array of unique engine IDs. Omitted feature switches default to true.
  An absent default file keeps all 103 tools. An invalid file or a missing explicit path stops startup.
- The configured default engine is used when enabled. Otherwise the first selected engine is the default.
  Sessions, child runs, explicit handoffs, fallback targets, capability and quota queries use the selection.
  A saved session on a disabled engine cannot be resumed on that engine.
- The switches control the corresponding tool groups in the table below. Native engine tools follow
  the engine list independently. `codex_review` uses `codex exec`, and `codex_resume` is available
  with `codex` or `codex-app`. For Desktop alone, use `codex_desktop_import` or `session_start`.
  Disabling modes also removes the session mode parameter. Disabling UltraApp turns off its HTTP
  routes and Forge router. Commands available inside an engine still follow that engine's own settings.
- Restart `clawo serve` if running, then reconnect the MCP hosts. The bridge checks the profile on
  the authenticated `GET /tool` response before delegating to another process. A mismatch calls for
  restarting those processes with matching profiles. Check `tools/list` and `engine_capabilities`
  to see the active selection. Engine software and sign-in are managed on the host.

### What the model sees

The MCP initialization response describes the tool groups available on this connection and,
for engine selection, the deployed engine IDs. Tool descriptions, nested parameter help,
examples and input choices use the active profile. A narrower `CLAWO_MCP_TOOLS` selection
also removes directions to call omitted companion tools. The shared server retains its own
deployment for other clients. The tool list can be refreshed by reconnecting the host.

Delegation tools, reply blocks, swarm instructions and the Autoloop planner use deployed
targets. A session can narrow these targets further. The manager checks the resolved engine
before launch even if the client ignores the schema or sends a previously saved request.

## Tool filtering

A set of 103 tools is a lot for a small context window. Reduce noise either at the host level (most hosts have an `include` / `exclude` filter — see Hermes example above) or at the server level via `CLAWO_MCP_TOOLS`:

```bash
CLAWO_MCP_TOOLS="session_start,session_send,session_stop,council_start,council_status" clawo-mcp
```

Both are valid; host-level filtering keeps the config in one place, server-level filtering hides tools before the host even sees them.

`CLAWO_MCP_TOOLS` also takes toolsets, named with `@`, alone or beside tool names (`@core,@modes,msg_send`). Every tool is in exactly one toolset:

| Toolset       | Tools                                                                                                                                                                                                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@core`       | `session_start`, `session_send`, `session_handoff`, `session_stop`, `session_list`, `sessions_overview`, `coding_session_status`, `session_grep`, `session_compact`, `session_update_tools`, `session_switch_model`, `session_command`, `engine_quota`, `engine_capabilities`, `session_aside`, `session_rewind` |
| `@modes`      | `fanout_*`, `workflow_*`, `verify_run`, `council_*`, `ultraplan_*`, `ultrareview_*`                                                                                                                                                                                                                              |
| `@messaging`  | `msg_send`, `msg_inbox`, `msg_who`, `session_send_to`, `session_inbox`, `session_deliver_inbox`, `team_list`, `team_send`                                                                                                                                                                                        |
| `@codex-desktop` | All 14 `codex_desktop_*` tools: native Desktop status, projects, threads, models, import, read, rename, open, submit, wait, respond, attachments, goal and inspect. |
| `@codex-app`  | The 13 non-Desktop Codex tools: codex-app's goal and thread tools, `codex_resume` and `codex_review` (excludes `codex_desktop_*`)                                                                                                                                                                                                                                  |
| `@claude-cli` | `claude_goal_*`, `claude_agents_list`, `plugin_details`, `project_purge`, `coding_agents_list`                                                                                                                                                                                                                   |
| `@autoloop`   | `autoloop_*`                                                                                                                                                                                                                                                                                                     |
| `@ultraapp`   | `ultraapp_*`                                                                                                                                                                                                                                                                                                     |
| `@all`        | every tool                                                                                                                                                                                                                                                                                                       |

Unset or blank, the server serves every tool; a value of separators only (`,`) serves none and warns, so an allowlist built from an empty list does not expose everything. Each entry that names neither a tool nor a toolset gets a warning on stderr, even when the rest of the list matches, so a misspelt name does not drop a tool silently.

For native Codex Desktop plus the core session controls, use `CLAWO_MCP_TOOLS="@core,@codex-desktop"`.
`@codex-desktop` alone exposes only the 14 Desktop tools; it does not include `session_start` / `session_send`.
Toolsets combine with individual tool names, and `@all` includes every deployed tool (103 by default). This is the Desktop
fork's extra toolset, not a claim that upstream npm includes the Desktop engine.

A reasonable minimum set for "let the model drive a single Claude Code session":

- `session_start`, `session_send`, `session_stop`, `session_list`, `coding_session_status`

For "let the model run councils and review work":

- `council_start`, `council_status`, `council_review`, `council_accept`, `council_reject`

For "let the model commission an ultrareview before merging":

- `ultrareview_start`, `ultrareview_status`

---

## Tool annotations

`clawo-mcp` advertises [tool annotations](https://modelcontextprotocol.io/specification/latest/server/tools#annotations) so hosts can prefer safer tools when reasoning:

| Annotation                        | Tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `readOnlyHint` + `idempotentHint` | `session_list`, `sessions_overview`, `coding_session_status`, `session_grep`, `session_inbox`, `coding_agents_list`, `team_list`, `msg_who`, `council_status`, `council_review`, `ultraplan_status`, `ultrareview_status`, `autoloop_status`, `autoloop_list`, `codex_goal_get`, `claude_goal_status`, `claude_agents_list`, `plugin_details`, `codex_models`, `codex_thread_list`, `fanout_status`, `workflow_status`, `workflow_list`, `ultraapp_list`, `ultraapp_get`, `ultraapp_status`, `engine_quota`, `engine_capabilities`                                                                                                         |
| `destructiveHint`                 | `session_stop`, `council_abort`, `council_accept`, `council_reject`, `autoloop_stop`, `project_purge`, `codex_interrupt`, `codex_rollback`, `fanout_abort`, `workflow_cancel`, `ultraapp_build_cancel`, `ultraapp_promote_version`, `ultraapp_stop_container`, `ultraapp_delete`, `session_rewind`                                                                                                                                                                                                                                                                                                                                         |
| `openWorldHint`                   | `session_start`, `session_send`, `session_handoff`, `team_send`, `session_send_to`, `session_deliver_inbox`, `msg_send`, `council_start`, `council_inject`, `ultraplan_start`, `ultrareview_start`, `autoloop_start`, `autoloop_chat`, `autoloop_resume`, `codex_resume`, `codex_review`, `codex_goal_set`, `codex_goal_resume`, `session_compact`, `session_command`, `session_aside`, `claude_goal_set`, `codex_steer`, `fanout_start`, `workflow_start`, `workflow_resume`, `workflow_approve`, `verify_run`, `ultraapp_new`, `ultraapp_answer`, `ultraapp_add_file`, `ultraapp_spec_edit`, `ultraapp_build_start`, `ultraapp_feedback` |
| none                              | `msg_inbox`, `autoloop_reset_agent`, `autoloop_rebind_role`, `codex_goal_pause`, `codex_goal_clear`, `session_update_tools`, `session_switch_model`, `claude_goal_clear`, `codex_fork`, `workflow_steer`, `workflow_forum`, `ultraapp_start_container`                                                                                                                                                                                                                                                                                                                                                                                     |

Desktop tools have explicit hints (these override the broad groups above):

| Desktop tools | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
| --- | --- | --- | --- | --- |
| `codex_desktop_status`, `codex_desktop_projects`, `codex_desktop_threads`, `codex_desktop_models`, `codex_desktop_read`, `codex_desktop_wait`, `codex_desktop_inspect` | true | default | true | false |
| `codex_desktop_import` | false | false | false | false |
| `codex_desktop_rename`, `codex_desktop_open`, `codex_desktop_respond` | false | false | true | false |
| `codex_desktop_submit` | false | false | false | true |
| `codex_desktop_attachments` | false | default | false | false |
| `codex_desktop_goal` | false | default | false | true |

A submit with `requestId` has durable idempotency for that request, but the tool permits calls without it and
therefore is not advertised as generally idempotent. `respond` may open UI for a person; it cannot approve,
reject or answer a native interaction itself.

Every registered tool has an entry. A hint that is not set takes the MCP default — not read-only, destructive, open-world — so the tools in the last row are advertised at the defaults, and so is each unset hint in the other rows.

---

## Troubleshooting

**The host shows no tools after restart**

- Confirm `clawo-mcp` resolves on PATH: `which clawo-mcp`. If you used a non-global install, use the absolute path in `command`.
- Confirm the host logs (Hermes: `~/.hermes/logs/`, Claude Desktop: View → Open Logs Folder). Look for the `[clawo-mcp]` lines; a server that started prints `mcp server ready — exposing N of M tools over stdio`.

**Engine starts but fails with `command not found`**

- The underlying coding CLI (`claude`, `codex`, `agy`, etc.) is not on PATH in the host's subprocess environment. Either install globally, pass an explicit `PATH` in the host's `env` block, or point at the binary with `CLAUDE_BIN` / `CODEX_BIN` / `AGY_BIN` / `GROK_BIN` / `OPENCODE_BIN`.

**`401` / `auth` errors from a session**

- The corresponding API key is missing from the `env` block. Hosts do not inherit your shell environment.

**Tool list comes back empty**

- `CLAWO_MCP_TOOLS` filter is set to names that don't exist. Stderr prints a warning for each entry that names neither a tool nor a toolset, and, when nothing matched, one that lists every toolset and tool name; correct the filter from those, or drop it to expose everything.

**Port 18796 in use error**

- Normal MCP reuses an authenticated Claw listener, or binds the default shared server when absent. An unrelated service or an authentication refusal is an error, not a reason to bypass authentication or run a competing manager. Check the configured `CLAWO_API_URL` and server token. Use `CLAWO_MCP_STANDALONE=1` only when intentional isolation is wanted.

---

## MCP vs OpenClaw plugin: when to use which

| Use case                                                                                                                              | Recommended form                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| You already run OpenClaw and want the tools available to every OpenClaw agent                                                         | OpenClaw plugin                                                                        |
| You want to drive coding agents from Hermes Agent, Claude Desktop, Cursor, Cline, Continue, Zed, Windsurf, Goose, or another MCP host | MCP server                                                                             |
| You want to call the orchestrator from a non-MCP custom runtime (Python, Go, …)                                                       | Standalone `clawo serve` HTTP API                                                      |
| You want an OpenAI-compatible client (a webchat, a gateway) to talk to a coding session                                               | `/v1/chat/completions` on `clawo serve` — see [`openai-compat.md`](./openai-compat.md) |
| You want an editor (Zed, JetBrains, Neovim, Emacs, VS Code) to use the orchestrator as its coding agent                               | ACP agent (`clawo acp`) — see [`acp.md`](./acp.md)                                     |

The same package supports all of these — they share the SessionManager, and the MCP server and the OpenClaw plugin share the tool definitions. Pick whichever entry point matches your host.

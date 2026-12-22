/**
 * Model-facing text follows the catalog. The deployment controls the shared
 * registry. A stdio host may remove more tools after that registry is built.
 */
import type { Deployment } from './deployment.js';
import { MCP_TOOLSETS } from './mcp-toolsets.js';
import type { EngineType } from './types.js';
import { mcpTransports } from './mcp-servers.js';

type Schema = Record<string, unknown>;
type Tool = { name: string; description: string; parameters: Schema };

export const IMAGE_ENGINES: ReadonlySet<EngineType> = new Set([
  'claude',
  'codex',
  'codex-app',
  'grok',
  'opencode',
  'cursor',
  'a2a',
  'acp',
]);
export const AGENT_DEFINITION_ENGINES: ReadonlySet<EngineType> = new Set(['claude', 'grok', 'cursor']);

/** Only describe tools offered on this connection. A group can be partial. */
export function catalogInstructions(names: ReadonlySet<string>, policy?: Deployment): string {
  if (!names.size) return 'No tools are available on this connection.';
  const groups = Object.entries(MCP_TOOLSETS)
    .filter(([, members]) => members.some((n) => names.has(n)))
    .map(([group]) => (group === 'codex-app' && policy && !policy.engines.includes('codex-app') ? 'codex' : group));
  const lines = [
    'Use only the tools returned by tools/list and the choices in their input schemas. If a required operation is unavailable, explain what is missing instead of retrying it under another name.',
    `This connection exposes tools from ${groups.join(', ')}.`,
  ];
  if (policy && ['core', 'modes', 'autoloop'].some((group) => groups.includes(group))) {
    lines.push(
      `Select engines only from ${policy.engines.join(', ')}. Apply this list to every target, including nested specifications and fallback engines.`,
    );
  }
  if (names.has('engine_capabilities'))
    lines.push('Check engine_capabilities for supported operations before choosing an engine.');
  if (names.has('codex_desktop_threads'))
    lines.push('Use codex_desktop_threads to find conversations in the running desktop app.');
  if (names.has('codex_desktop_submit') && names.has('codex_desktop_wait'))
    lines.push(
      'Track a submission with codex_desktop_wait using its deliveryId. A wait timeout does not cancel a task.',
    );
  return lines.join(' ');
}

/** Generate guidance for fields whose supported engines or examples vary. */
export function deploymentField(name: string, key: string, policy: Deployment): string | undefined {
  const { engines, features } = policy;
  const on = (...supported: EngineType[]) => engines.filter((e) => supported.includes(e)).join(', ');
  if (key === 'command' && ['session_send', 'fanout_start', 'workflow_start', 'council_start'].includes(name))
    return (
      'Use one command supported by the selected engine.' + (features.modes ? ' Choose either command or mode.' : '')
    );
  if (name.startsWith('codex_goal_') && key === 'name' && !engines.includes('codex-desktop'))
    return 'Managed codex-app session name.';
  if (name === 'codex_goal_set' && key === 'objective') return 'The concrete objective and its completion criteria.';
  if (name === 'codex_resume' && key === 'session_id') return 'ID of the saved thread to resume.';
  if (name === 'codex_resume' && key === 'cwd') return 'Working directory for the resumed thread.';
  if (key === 'checkEnv')
    return 'Environment for command and metric checks. A sandboxed run uses minimal by default (toolchain variables and passEnv). Otherwise the server environment is used.';
  if (key === 'awaitBackground')
    return 'Wait for work left running by this turn and include its reported results. Applies only to engines supporting background work.';
  if (name === 'session_start') {
    switch (key) {
      case 'orchestratorRoles':
        return 'For the agy Orchestrator model, use model IDs or labels reported by agy models for planner and executor. Omit a role to keep its default.';
      case 'planner':
      case 'executor':
        return `The agy ${key} model ID or label.`;
      case 'model':
        return 'Model ID or alias supported by the selected engine. Omit for its default.';
      case 'codexConfig':
        return `Config overrides for ${on('codex', 'codex-app')}. Use TOML values. The session manages sandbox, approvals and effort.`;
      case 'codexFeatures':
        return `Feature flags for ${on('codex', 'codex-app')}. Supply enable and disable arrays of feature names.`;
      case 'addDir':
        return `Additional directories the session may use besides cwd. Supported on ${on('claude', 'codex', 'codex-app', 'agy', 'cursor', 'grok')}. A resumed thread can retain its original directories.`;
      case 'appendSystemPrompt':
        return 'Additional instructions for this session. Engines without a native system prompt can receive them in the task text.';
      case 'agents':
        return `Named subagent definitions with description and prompt. Supported on ${engines.filter((e) => AGENT_DEFINITION_ENGINES.has(e)).join(', ')}.`;
      case 'mcpServers':
        return `Extra MCP servers for this session only. Supported on ${engines.filter((e) => mcpTransports(e).length).join(', ')}. Use command and args for stdio or url and optional headers for HTTP. Check the engine's supported transports and read-only restrictions.`;
      case 'sessionName':
        return `Set the conversation name on ${on('claude', 'opencode', 'codex-app')}.`;
      case 'turnCommand':
        return 'Route each message through a command supported by this engine. Messages starting with a slash run directly.';
      case 'messaging':
        return 'Join the standing forum to receive messages and reply to members. Set false to opt out. Set tools to true to expose messaging tools to an agent that supports session MCP servers.';
      case 'delegation':
        return `Let the agent delegate tasks${features.modes ? ', modes' : ''} and engine commands. Set true or provide engines, limits and notification preferences. Targets must use ${engines.join(', ')}. Child sessions inherit permissions and share the budget. Incompatible with worktree.`;
      case 'turnNote':
        return 'Include the clock, turn deadline and remaining budget in each message when applicable.';
      case 'sandboxMode':
        return (
          'Select the sandbox policy for this session. Check support before requesting read-only access.' +
          (engines.includes('codex-desktop') ? ' codex-desktop refuses enforced read-only sessions.' : '')
        );
      case 'pluginDir':
        return `Local plugin directories for ${on('claude', 'cursor')}.`;
      case 'disableSlashCommands':
        return `Pass slash-prefixed messages as text on ${on('agy', 'claude', 'grok')}.`;
      case 'autoCompactWindow':
        return `Auto-compaction window for ${on('agy', 'claude')}. Use auto or a token count of at least 100000.`;
      case 'resumeSessionId':
        return (
          'Resume a conversation by its native ID on the same engine.' +
          (engines.includes('codex-desktop') ? ' Use the native thread ID for codex-desktop.' : '')
        );
    }
  }
  if (name === 'session_send') {
    switch (key) {
      case 'effort':
        return 'Reasoning effort for this message only, subject to the selected engine’s supported levels.';
      case 'timeout':
        return 'Turn timeout in milliseconds. Omit to use the operation default.';
      case 'plan':
        return 'Request a plan for this turn. Some engines receive a planning instruction only. For enforced read-only access, choose an engine and sandbox that provide it.';
      case 'images':
        return `Absolute paths to PNG, JPEG, GIF or WebP files up to 20 MB each under the session, additional or temporary directories. Supported engines: ${engines.filter((e) => IMAGE_ENGINES.has(e)).join(', ')}. Live agents must accept image inputs.`;
    }
  }
  if (key === 'agents' && ['fanout_start', 'workflow_start'].includes(name))
    return `Assign each agent a name and an engine from ${engines.join(', ')}. Use the item schema for model, role and turn options. Give parallel writers separate workspaces.`;
  if (name === 'fanout_start' && key === 'objective')
    return 'Run this agent until its objective is met or the run stops. Choose an engine supporting goals. Incompatible with synthesis.';
  if (name === 'workflow_start' && key === 'template')
    return 'Choose a built-in workflow instead of supplying spec. solve implements, reviews, verifies and repairs. goal works on one objective. The mode templates run the selected agents in their assigned roles.';
  if (name === 'workflow_start' && key === 'nativeGoal')
    return 'Request the engine’s own goal loop where available. Check nativeGoal support before setting this option.';
  if (name === 'ultraplan_start' && key === 'forum')
    return 'Enable the planner’s forum for questions and replies (default true), disable with false, or supply a forum configuration.';
  return undefined;
}

export function deploymentDescription(name: string, policy: Deployment, original: string): string {
  const targets = policy.engines.join(', ');
  if (!policy.engines.includes('codex-desktop')) {
    const app: Record<string, string> = {
      codex_goal_set: 'Set a long-running objective for a codex-app session.',
      codex_goal_get: 'Read the current codex-app goal without starting a turn.',
      codex_goal_pause: 'Pause the codex-app goal.',
      codex_goal_resume: 'Resume a paused codex-app goal.',
      codex_goal_clear: 'Clear the codex-app goal.',
      codex_interrupt: 'Cancel the in-flight codex-app turn.',
      codex_steer: 'Add input to a running codex-app turn or send a normal turn when idle.',
      codex_fork: 'Branch a codex-app thread and return the new thread ID.',
      codex_rollback: 'Drop the last N turns from a codex-app thread. Edited files are unchanged.',
      codex_models: 'List models and reasoning efforts for a codex-app session.',
      codex_thread_list: 'List threads through a codex-app session with optional filters.',
    };
    if (app[name]) return app[name];
  }
  switch (name) {
    case 'session_start':
      return `Start a persistent session on ${targets}. Omit engine for the deployment default.`;
    case 'engine_capabilities':
      return `Check supported operations for a live session or one or all deployed engines (${targets}). Includes sandbox, image, quota, command and session capabilities${policy.features.modes ? ' and available mode routes' : ''}.`;
    case 'session_rewind':
      return 'Rewind by turn count or message where supported. Request files only if the engine can restore them. Rewinding the conversation alone leaves files unchanged.';
    case 'session_command':
      return 'List commands supported by a session or run one from that list. A command that starts a turn waits for the current message. Interactive-only commands are refused.';
    case 'team_list':
      return 'List other active sessions and their engines, states and turn counts. Members of an orchestrated run belong to its own forum.';
    case 'session_send_to':
      return 'Send from a session to a member of the standing forum. Delivery can occur mid-turn, when idle or at the next turn. Replies return to the sender. Use * for every other session of this server. Run members use their own forum.';
    case 'msg_send':
      return 'Send a message as the current forum member. Address a member by name or a linked peer as <peer>.<member>. For a reply, set re to the message ID and address its sender. Requires an active member identity.';
    case 'fanout_start':
      return `Run one task on multiple agents using ${targets}, optionally synthesizing their answers. Writers sharing a workspace take turns. Read-only agents can run concurrently. Returns an ID for the background run.`;
    case 'ultraplan_start':
      return 'Explore the project and produce an implementation plan on the default engine. The planner can ask questions on the run forum. Runs in the background.';
    case 'autoloop_start':
      return `Start a planning, coding and review loop. Assign each role an engine from ${policy.engines.filter((e) => e !== 'acp' && e !== 'a2a').join(', ')}. The planner starts the other roles after plan approval. Returns run_id and the planner session name.`;
    case 'autoloop_resume':
      return policy.engines.includes('custom')
        ? original
        : 'Resume a paused loop. For a pending live send timeout, increase send_timeout_ms and supply the matching pending_dispatch_id. Ordinary pauses need no timeout fields. Check the returned state before reporting completion.';
    case 'codex_desktop_status':
      return 'Read the native Desktop connection, advertised tools and dedicated executor configuration without submitting a task or initializing an executor.';
    case 'codex_resume':
      return policy.engines.includes('codex')
        ? 'Resume a saved thread using codex by default. Supply a thread ID or use last for the most recent CLI thread.'
        : 'Resume a saved thread by ID using codex-app by default.';
    default:
      return original;
  }
}

/** A client-side subset can remove a companion tool mentioned in the original
 * documentation. Keep parameter names, schema constraints and actual data intact. */
const toolReference = new RegExp('\\b(' + Object.values(MCP_TOOLSETS).flat().join('|') + ')\\b', 'g');

// Keep essential semantics when the normal help links to a missing companion.
const standaloneHelp: Record<string, string> = {
  session_handoff:
    'Continue a session on another engine or model in the same working directory. The new session receives a text copy of the history. The original session keeps running. Include message to start a turn immediately.',
  session_stop: 'Stop the session and remove its resume entry. Reusing its name starts a new conversation.',
  session_list: 'List active and saved sessions.',
  sessions_overview: 'Show readiness, activity, cost and context usage across active sessions.',
  team_send: 'Send a team message to a member of the standing forum.',
  council_accept:
    'Finalize the council only after reviewing the result. This removes its worktrees, council branches, plan and review directory.',
  session_rewind:
    'Rewind to a message or drop recent turns where supported. File restoration requires explicit support.',
  session_send_to:
    'Send from a session to a member of the standing forum. Use * for all other sessions. Run members use a separate forum.',
  ultraplan_start: 'Start a background planning session. The planner may ask questions on the run forum.',
  'session_send.model': 'Override the model for this turn only if the current engine supports per-turn selection.',
  'session_handoff.message': 'Send a first instruction immediately after handing off the conversation.',
  'codex_desktop_wait.deliveryId': 'Durable delivery ID from the original submission.',
  'autoloop_start.forum':
    'Enable the shared role forum (default true), supply a forum configuration or disable it with false.',
  'ultrareview_start.forum':
    'Report independent findings on a run forum. Use false to disable it or supply a forum configuration.',
};

export function scopeReferences<T extends Tool>(tool: T, visible: ReadonlySet<string>): T {
  function describe(text: string, field = ''): string {
    const hidden = (text.match(toolReference) ?? []).filter((n) => !visible.has(n));
    if (!hidden.length) return text;
    const fallback = standaloneHelp[field ? `${tool.name}.${field}` : tool.name];
    if (fallback) return fallback;
    if (field === 'id' || field === 'run_id') return 'The existing run ID.';
    if (field === 'contract')
      return 'Caller-defined acceptance checks. Supply your own checks, independent of the agent under review.';
    if (field === 'permissionMode' || field === 'sandboxMode')
      return 'Policy for this agent. Use a supported read-only sandbox when writes must be prevented.';
    // Remove optional follow-up advice as a unit, including imperative verbs.
    return (
      text
        .split(/(?<=[.!?;])\s+/)
        .filter((sentence) => !hidden.some((n) => sentence.includes(n)))
        .join(' ') ||
      (field ? `Supply ${field} according to its schema.` : 'Use the parameters below for this operation.')
    );
  }
  function visit(node: unknown, fieldName = ''): void {
    if (!node || typeof node !== 'object') return;
    for (const [key, field] of Object.entries(node)) {
      if (key === 'description' && typeof field === 'string') (node as Schema)[key] = describe(field, fieldName);
      else if (typeof field === 'object') visit(field, key);
    }
  }
  const parameters = structuredClone(tool.parameters);
  visit(parameters);
  return { ...tool, description: describe(tool.description), parameters };
}

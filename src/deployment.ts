/**
 * The deployment is a process-wide selection. Read it once, before publishing
 * any tools, so that the advertised schemas and execution policy stay together.
 * config.json's "engines" is a map of session defaults, not this allowlist.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_TYPES, type EngineType } from './types.js';
import { MCP_TOOLSETS } from './mcp-toolsets.js';
import { AGENT_DEFINITION_ENGINES, IMAGE_ENGINES, deploymentField } from './tool-guidance.js';

const FEATURES = ['core', 'messaging', 'modes', 'autoloop', 'ultraapp'] as const;
type Feature = (typeof FEATURES)[number];
type Fields = Record<string, unknown>;

export interface Deployment {
  readonly engines: readonly EngineType[];
  readonly features: Readonly<Record<Feature, boolean>>;
}

export class DeploymentDeniedError extends Error {}

function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseDeployment(value: unknown): Deployment {
  if (!object(value) || Object.keys(value).some((key) => key !== 'engines' && key !== 'features')) {
    throw new Error('Expected a deployment object with engines and optional features');
  }
  if (!Array.isArray(value.engines) || !value.engines.length) {
    throw new Error('engines must be a non-empty list');
  }
  const engines: EngineType[] = [];
  for (const engine of value.engines) {
    if (typeof engine !== 'string' || !ENGINE_TYPES.includes(engine as EngineType)) {
      throw new Error(`Unknown deployment engine '${String(engine)}'. Choose from ${ENGINE_TYPES.join(', ')}`);
    }
    if (engines.includes(engine as EngineType)) throw new Error(`Duplicate deployment engine '${engine}'`);
    engines.push(engine as EngineType);
  }
  const features = { core: true, messaging: true, modes: true, autoloop: true, ultraapp: true };
  if (value.features !== undefined) {
    if (!object(value.features)) throw new Error('features must be an object');
    for (const [key, enabled] of Object.entries(value.features)) {
      if (!FEATURES.includes(key as Feature) || typeof enabled !== 'boolean') {
        throw new Error(`Unknown feature or non-boolean value for features.${key}`);
      }
      features[key as Feature] = enabled;
    }
  }
  return Object.freeze({ engines: Object.freeze(engines), features: Object.freeze(features) });
}

let snapshot: { path: string; policy?: Deployment } | undefined;

export function deployment(): Deployment | undefined {
  const explicit = process.env.CLAWO_DEPLOYMENT;
  if (!explicit && process.env.VITEST) return undefined;
  const path = explicit || join(homedir(), '.claw-orchestrator', 'deployment.json');
  if (snapshot?.path === path) return snapshot.policy;
  try {
    const policy = parseDeployment(JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')));
    snapshot = { path, policy };
    return policy;
  } catch (err) {
    if (!explicit && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      snapshot = { path };
      return undefined;
    }
    throw new Error(`Cannot load deployment ${path}: ${(err as Error).message}`);
  }
}

export function engineEnabled(engine: EngineType): boolean {
  return deployment()?.engines.includes(engine) ?? true;
}

export function requireEngine(engine: EngineType): void {
  if (!engineEnabled(engine)) throw new DeploymentDeniedError(`Engine '${engine}' is disabled by this deployment`);
}

export function featureEnabled(feature: Feature): boolean {
  return deployment()?.features[feature] ?? true;
}

export function requireFeature(feature: Feature): void {
  if (!featureEnabled(feature)) throw new DeploymentDeniedError(`Feature '${feature}' is disabled by this deployment`);
}

/** Preserve narrower engine:model and engine:preset lists from the parent session. */
export function deployedTargets(targets?: string[]): string[] | undefined {
  const policy = deployment();
  if (!policy) return targets;
  return (
    targets?.filter((target) => policy.engines.includes(target.split(':', 1)[0].trim() as EngineType)) ?? [
      ...policy.engines,
    ]
  );
}

const groups = new Map(
  Object.entries(MCP_TOOLSETS).flatMap(([group, tools]) => tools.map((name) => [name, group] as const)),
);

export function toolEnabled(name: string, policy: Deployment): boolean {
  const has = (engine: EngineType) => policy.engines.includes(engine);
  const group = groups.get(name);
  if (group === 'claude-cli') return has('claude');
  if (group === 'codex-desktop') return has('codex-desktop');
  if (group === 'codex-app') {
    if (name === 'codex_review') return has('codex');
    if (name === 'codex_resume') return has('codex') || has('codex-app');
    return has('codex-app');
  }
  return !!group && policy.features[group as Feature];
}

/** Only descend into scheduling fields. User data (e.g. a JSON schema, file,
 * tool arguments or arbitrary MCP environment keys) may also contain "engine". */
const nested = new Set([
  'agents',
  'agent',
  'coordinator',
  'fixer',
  'scouts',
  'implementer',
  'reviewer',
  'reviewers',
  'planner',
  'coder',
  'executor',
  'delegation',
  'swarm',
  'spec',
  'nodes',
  'workflow',
  'config',
  'mode',
  'modeOptions',
  'judge',
  'binding',
  'workers',
]);
const selectors = new Set([
  'engine',
  'synthesisEngine',
  'plannerEngine',
  'coderEngine',
  'reviewerEngine',
  'planner_engine',
  'coder_engine',
  'reviewer_engine',
]);
const lists = new Set(['engines', 'fallbackEngines', 'judge']);

function target(value: unknown): void {
  if (typeof value === 'string') requireEngine(value.split(':', 1)[0].trim() as EngineType);
  else if (object(value)) checkDeploymentOptions(value);
}

function checkMode(mode: unknown): void {
  requireFeature('modes');
  const route = typeof mode === 'string' ? mode.split('@', 2)[1]?.trim() : object(mode) ? mode.route : undefined;
  if (typeof route === 'string' && route && !['auto', 'native', 'clawo'].includes(route)) target(route);
}

/** Preflight explicit targets before creating workspaces or starting part of a run.
 * SessionManager separately checks the resolved engine, including restarts and failover. */
export function checkDeploymentOptions(value: unknown): void {
  if (!deployment()) return;
  if (Array.isArray(value)) {
    for (const entry of value) checkDeploymentOptions(entry);
    return;
  }
  if (!object(value)) return;
  if (value.kind === 'autoloop') requireFeature('autoloop');
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined || field === null) continue;
    if (selectors.has(key)) {
      // A goal named "codex" runs on the app-server in the workflow kernel.
      if (
        key === 'engine' &&
        field === 'codex' &&
        (value.kind === 'goal' || value.template === 'goal' || value.objective !== undefined)
      ) {
        requireEngine('codex-app');
      } else requireEngine(field as EngineType);
    }
    if (lists.has(key) && Array.isArray(field)) for (const entry of field) target(entry);
    if (key === 'executor' && typeof field === 'string') target(field);
    if (key === 'mode') checkMode(field);
    if (key === 'fallbackEngines' && typeof field === 'string') {
      for (const entry of field.split(',').filter((entry) => entry.trim())) target(entry);
    }
    if ((key === 'swarm' || key === 'ultracode') && field) requireFeature('modes');
    if (key === 'messaging' && field) requireFeature('messaging');
    if (key === 'agents' && !Array.isArray(field)) continue; // Claude's own named subagent definitions.
    if (nested.has(key) && typeof field === 'object') checkDeploymentOptions(field);
  }
}

/** Native HTTP endpoints also exist beside /tool. They share the deployment
 * but not a particular MCP client's additional CLAWO_MCP_TOOLS filter. */
export function routeEnabled(path: string): boolean {
  if (!deployment()) return true;
  if (path.startsWith('/codex-desktop/')) return engineEnabled('codex-desktop');
  if (/^\/(workflow|council|swarm|fanout)\//.test(path)) return featureEnabled('modes');
  if (path.startsWith('/ultraapp/')) return featureEnabled('ultraapp');
  if (path.startsWith('/autoloop/')) return featureEnabled('autoloop');
  if (path.startsWith('/session/team-')) return featureEnabled('messaging');
  if (/^\/sessions?\//.test(path)) return featureEnabled('core');
  return true;
}

/** An engine-specific option is useful if at least one of its consumers is present. */
function fieldEnabled(key: string, policy: Deployment, tool: string): boolean {
  const has = (engine: EngineType) => policy.engines.includes(engine);
  if (/^(acpAgent|synthesisAcpAgent|acpMode)$/.test(key)) return has('acp');
  if (/^(a2aAgent|synthesisA2aAgent)$/.test(key)) return has('a2a');
  if (/custom_engine$|customengine(refs?)?$/i.test(key)) return has('custom');
  if (tool === 'session_start' && key === 'agents') return policy.engines.some((e) => AGENT_DEFINITION_ENGINES.has(e));
  if (tool === 'session_send' && key === 'images') return policy.engines.some((e) => IMAGE_ENGINES.has(e));
  if (key === 'addDir')
    return policy.engines.some((e) => ['claude', 'codex', 'codex-app', 'agy', 'cursor', 'grok'].includes(e));
  if (key === 'disableSlashCommands') return has('agy') || has('claude') || has('grok');
  if (key === 'sessionName') return has('claude') || has('codex-app') || has('opencode');
  if (key.startsWith('desktop')) return has('codex-desktop');
  if (['codexProfile', 'ignoreUserConfig', 'ignoreRules'].includes(key)) return has('codex');
  if (['codexConfig', 'codexFeatures'].includes(key)) return has('codex') || has('codex-app');
  if (key === 'orchestratorRoles') return has('agy');
  if (key === 'trustProject') return has('grok');
  if (key === 'pluginDir') return has('claude') || has('cursor');
  if (key === 'autoCompactWindow') return has('claude') || has('agy');
  if (key === 'mcpServers')
    return ['claude', 'codex', 'codex-app', 'cursor', 'opencode', 'acp'].some((e) => has(e as EngineType));
  if (key === 'messaging') return policy.features.messaging;
  if (tool === 'codex_resume' && key === 'last') return has('codex');
  if (tool === 'session_start' && ['tools', 'bare', 'outputStyle'].includes(key)) return has('claude');
  if (['swarm', 'mode', 'modes'].includes(key)) return policy.features.modes;
  if (key === 'ultracode') return has('claude') && policy.features.modes;
  if (
    [
      'claudeAccount',
      'instructionDirs',
      'strictMcpConfig',
      'fastMode',
      'appendSubagentSystemPrompt',
      'forwardSubagentText',
      'enableToolSearch',
      'enableAgentTeams',
      'enableAutoMode',
      'restricted',
      'chrome',
      'permissionPromptTool',
      'crossSessionInbound',
      'fromPr',
      'pluginUrl',
      'advisor',
      'settingSources',
      'channels',
      'forkSubagent',
    ].includes(key)
  )
    return has('claude');
  return true;
}

/** Build a fresh schema. Do not edit session-params.ts's shared CLI/defaults definitions. */
export function deployedSchema(name: string, original: Fields, policy: Deployment): Fields {
  const schema = structuredClone(original);
  const engines = policy.engines;
  function visit(node: Fields): void {
    if (object(node.items)) visit(node.items);
    if (!object(node.properties)) return;
    for (const [key, field] of Object.entries(node.properties)) {
      if (!object(field)) continue;
      if (!(key === 'mode' && name === 'codex_desktop_threads') && !fieldEnabled(key, policy, name)) {
        delete node.properties[key];
        continue;
      }
      const hint = deploymentField(name, key, policy);
      if (hint) field.description = hint;
      if (selectors.has(key)) {
        const supported = Array.isArray(field.enum) ? field.enum : undefined;
        const choices = engines.filter(
          (e) =>
            (!supported || supported.includes(e)) &&
            !(name === 'autoloop_rebind_role' && ['acp', 'custom', 'a2a'].includes(e)),
        );
        if (name === 'workflow_start' && node === schema) {
          // This parameter selects the goal transport. Its public spelling for app-server is codex.
          const cli = choices.indexOf('codex');
          if (cli !== -1) choices.splice(cli, 1);
          if (engines.includes('codex-app')) choices.push('codex');
        }
        if (!choices.length) {
          delete node.properties[key];
          continue;
        }
        field.enum = choices;
        field.description = `Engine for this operation (${choices.join(', ')}).`;
      }
      if (lists.has(key) && object(field.items) && field.items.type === 'string') {
        const supported = Array.isArray(field.items.enum) ? field.items.enum : undefined;
        if (supported) {
          const choices = engines.filter((e) => supported.includes(e));
          if (!choices.length) {
            delete node.properties[key];
            continue;
          }
          field.items.enum = choices;
        } else {
          field.items.pattern = `^(${engines.join('|')})(:.+)?$`;
        }
        field.description = supported
          ? `Allowed engines: ${(field.items.enum as string[]).join(', ')}.`
          : `Allowed engines: ${engines.join(', ')}. Preserve any model or preset suffix.`;
      }
      if (key === 'route') field.description = `auto, native, clawo or a deployed engine (${engines.join(', ')}).`;
      if (key === 'executor' && node === schema)
        field.description = 'Delegate work to an executor, given as engine[:model] or an object.';
      if (key === 'swarm')
        field.description =
          'Coordinate workers on the deployed engines. Supply true or worker limits and an engines list.';
      if (key === 'mode' && object(field.properties))
        field.description =
          'Run as boost, teamwork, swarm, workflow, best-of-n, deep-research, review or goal. Use verb, verb@route or the options object.';
      visit(field);
    }
  }
  visit(schema);
  return schema;
}

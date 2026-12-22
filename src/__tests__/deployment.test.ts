import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolsFor, SessionManager } from '../index.js';
import { deployment, parseDeployment, routeEnabled, deployedTargets } from '../deployment.js';
import { defaultEngine } from '../clawo-config.js';
import { discoverSharedClawServer } from '../mcp-bridge-client.js';
import { quotaEngines } from '../engine-quota.js';
import { MCP_TOOLSETS, selectMcpTools } from '../mcp-toolsets.js';
import { SESSION_START_PROPERTIES } from '../session-params.js';
import { ENGINE_TYPES } from '../types.js';
import { catalogInstructions, scopeReferences } from '../tool-guidance.js';
import { delegateScope, delegateTools, delegationBrief } from '../delegation.js';
import { coordinatorCharter } from '../swarm.js';
import { plannerMessage } from '../orchestrator.js';
import { applyPlannerToolCalls, type PlannerToolEffects } from '../autoloop/planner-tools.js';

const engines = ['claude', 'codex-desktop', 'agy'];
const profile = { engines, features: { core: true, messaging: true, modes: true, autoloop: true, ultraapp: false } };
const dirs: string[] = [];

function useProfile(data: unknown = profile) {
  const dir = mkdtempSync(join(tmpdir(), 'clawo-deploy-'));
  dirs.push(dir);
  const file = join(dir, 'deployment.json');
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  vi.stubEnv('CLAWO_DEPLOYMENT', file);
  vi.stubEnv('CLAWO_CONFIG', join(dir, 'defaults.json'));
  return file;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('deployment profiles', () => {
  it('builds client instructions and all nested help from the actual catalog', () => {
    useProfile();
    const tools = toolsFor({} as SessionManager);
    const names = new Set(tools.keys());
    const instructions = catalogInstructions(names, deployment());
    expect(instructions).toContain(engines.join(', '));
    expect(instructions).toContain('codex_desktop_wait');
    const text = JSON.stringify([instructions, ...tools.values()]);
    expect(text).not.toMatch(
      /codex-app|codex_(?!desktop_)|\bgrok\b|\bopencode\b|\bacp\b|\ba2a\b|[Cc]ustom[Ee]ngine|ultraapp|[Cc]ursor [Aa]gent|codex exec/i,
    );
    expect(text).toContain('codex-desktop');
    expect(text).toContain('claude');
    const only = new Set(['codex_desktop_wait']);
    expect(catalogInstructions(only, deployment())).not.toMatch(/claude|agy|codex_desktop_submit|modes|autoloop/);
    const wait = tools.get('codex_desktop_wait')!;
    expect(JSON.stringify(scopeReferences(wait, only))).not.toContain('codex_desktop_submit');
    expect(JSON.stringify(wait)).toContain('codex_desktop_submit');
    expect(catalogInstructions(new Set(), deployment())).toMatch(/No tools/);
  });

  it('honours narrower per-session delegation choices and removes disabled mode guidance', () => {
    useProfile({ engines: ['agy'], features: { modes: false, messaging: false, autoloop: false, ultraapp: false } });
    const tools = toolsFor({} as SessionManager);
    const help = JSON.stringify([...tools.values()]);
    expect(help).not.toMatch(/claude|codex|ultraapp|autoloop|workflow_|msg_send|grok|opencode/i);
    expect(tools.get('session_start')!.parameters.properties).toMatchObject({
      executor: { description: expect.stringContaining('engine[:model]') },
      orchestratorRoles: { properties: { executor: { description: expect.stringContaining('model ID') } } },
    });
    expect(delegationBrief(['blocks', 'shell'], {})).toContain('engine="agy"');
    expect(delegationBrief(['blocks', 'shell'], {})).not.toMatch(/--mode|mode=|codex/);
    expect(plannerMessage('hello', { engine: 'agy' }, '.')).not.toContain('mode="');
    const delegate = delegateTools(delegateScope({})).find((t) => t.name === 'delegate')!;
    expect(delegate.inputSchema.properties).not.toHaveProperty('mode');
    expect(delegate.inputSchema.required).toContain('engine');
    useProfile();
    const scoped = delegateScope({ engines: ['agy', 'grok'], modes: ['review'] });
    expect(scoped).toEqual({ engines: ['agy'], modes: ['review'] });
    const guidance = JSON.stringify(delegateTools(scoped));
    expect(guidance).toContain('agy');
    expect(guidance).not.toMatch(/codex|grok|claude|boost/);
    const charter = coordinatorCharter({ engines: ['claude:opus'] });
    expect(charter).toContain('engine="claude:opus"');
    expect(charter).not.toMatch(/codex|grok|agy|cursor/);
  });

  it('rejects an unavailable role before the planner launches subagents', async () => {
    useProfile();
    const spawnSubagents = vi.fn();
    const result = await applyPlannerToolCalls(
      [{ tool: 'spawn_subagents', args: { coder_engine: 'grok' } }],
      { spawnSubagents } as unknown as PlannerToolEffects,
      0,
    );
    expect(result.errors[0].error).toMatch(/disabled by this deployment/);
    expect(spawnSubagents).not.toHaveBeenCalled();
  });

  it('keeps the unconfigured registry intact and intersects the client filter with the deployment', () => {
    const manager = {} as SessionManager;
    expect(toolsFor(manager).size).toBe(103);
    useProfile();
    const tools = toolsFor(manager);
    const expected = ['core', 'messaging', 'modes', 'autoloop', 'claude-cli', 'codex-desktop'].flatMap(
      (group) => MCP_TOOLSETS[group],
    );
    expect(tools.size).toBe(76);
    expect([...tools.keys()].sort()).toEqual(expected.sort());
    expect(selectMcpTools('@all', [...tools.keys()]).names.size).toBe(76);
    expect(selectMcpTools('@core,@codex-app', [...tools.keys()]).names.size).toBe(16);
    expect(routeEnabled('/ultraapp/list')).toBe(false);
    expect(routeEnabled('/codex-desktop/status')).toBe(true);
    expect(deployedTargets(['agy:model', 'grok', 'claude'])).toEqual(['agy:model', 'claude']);
    expect(quotaEngines().sort()).toEqual([...engines].sort());
    expect(SESSION_START_PROPERTIES.engine.enum).toEqual(ENGINE_TYPES);
    const schema = (name: string) => tools.get(name)!.parameters.properties;
    expect(schema('session_start')).toMatchObject({
      engine: { enum: engines },
      executor: { properties: { engine: { enum: engines } } },
    });
    expect(schema('session_start')).not.toHaveProperty('customEngine');
    expect(schema('session_start')).not.toHaveProperty('codexConfig');
    expect(schema('session_start')).not.toHaveProperty('trustProject');
    expect(schema('session_start')).toHaveProperty('desktopProjectId');
    expect(schema('workflow_start')).toMatchObject({
      engine: { enum: engines },
      agents: { items: { properties: { engine: { enum: engines } } } },
    });
    expect(schema('fanout_start')).toMatchObject({ synthesisEngine: { enum: engines } });
    expect(schema('autoloop_start')).toMatchObject({ coder_engine: { enum: engines } });
    expect(schema('ultrareview_start')).toMatchObject({ engines: { items: { enum: engines } } });
  });

  it('keeps the CLI, app-server and native Desktop transports distinct', () => {
    useProfile({ engines: ['codex-app'], features: { core: false } });
    const app = toolsFor({} as SessionManager);
    expect(app.has('session_start')).toBe(false);
    expect(app.has('codex_interrupt')).toBe(true);
    expect(app.has('codex_review')).toBe(false);
    expect(app.has('codex_desktop_status')).toBe(false);
    expect(app.get('codex_resume')!.parameters.properties).toMatchObject({ engine: { enum: ['codex-app'] } });
    useProfile({ engines: ['codex'] });
    const cli = toolsFor({} as SessionManager);
    expect(cli.has('codex_review')).toBe(true);
    expect(cli.has('codex_steer')).toBe(false);
    expect(cli.has('codex_desktop_status')).toBe(false);
  });

  it('rejects invalid or absent explicit profiles without reverting to all tools', () => {
    for (const data of [
      {},
      { engines: [] },
      { engines: ['typo'] },
      { engines: ['agy', 'agy'] },
      { engines, features: { mode: true } },
      { engines, features: { modes: 0 } },
      { engines, extra: 42 },
    ]) {
      expect(() => parseDeployment(data)).toThrow();
    }
    const file = useProfile('{');
    expect(() => deployment()).toThrow(/Cannot load deployment/);
    vi.stubEnv('CLAWO_DEPLOYMENT', file + '.missing');
    expect(() => deployment()).toThrow(/Cannot load deployment/);
  });

  it('preflights explicit and nested targets before dispatch, even if a client ignores schemas', async () => {
    useProfile();
    const tools = toolsFor({} as SessionManager);
    const cases: [string, Record<string, unknown>][] = [
      ['session_start', { engine: 'codex' }],
      ['session_start', { executor: 'grok:x' }],
      ['session_start', { fallbackEngines: ['codex-app:model'] }],
      ['session_start', { delegation: { engines: ['acp:agent'] } }],
      ['session_start', { swarm: { engines: ['cursor'] } }],
      ['session_handoff', { engine: 'codex-app' }],
      ['session_send', { mode: 'boost@grok' }],
      ['session_send', { mode: { verb: 'teamwork', engines: ['custom:demo'] } }],
      ['engine_capabilities', { engine: 'opencode' }],
      ['fanout_start', { synthesisEngine: 'grok' }],
      ['workflow_start', { spec: { nodes: [{ kind: 'agent', engine: 'codex' }] } }],
      ['workflow_start', { reviewers: [{ engine: 'grok' }] }],
      ['autoloop_start', { coder_engine: 'grok' }],
    ];
    for (const [tool, args] of cases)
      await expect(tools.get(tool)!.execute('test', args)).rejects.toThrow(/disabled by this deployment/);
    await expect(SessionManager.prototype.startSession.call({} as SessionManager, { engine: 'codex' })).rejects.toThrow(
      /disabled by this deployment/,
    );
  });

  it('removes mode and messaging entry points independently of native Desktop thread listing', async () => {
    useProfile({ engines: ['agy', 'codex-desktop'], features: { messaging: false, modes: false, autoloop: false } });
    expect(defaultEngine()).toBe('agy');
    const manager = { codexDesktopThreads: vi.fn(async () => ({ threads: [] })) };
    const tools = toolsFor(manager as unknown as SessionManager);
    expect(tools.has('msg_send')).toBe(false);
    expect(tools.has('workflow_start')).toBe(false);
    expect(tools.has('autoloop_start')).toBe(false);
    expect(tools.has('claude_goal_set')).toBe(false);
    expect(tools.get('session_send')!.parameters.properties).not.toHaveProperty('mode');
    expect(tools.get('session_start')!.parameters.properties).not.toHaveProperty('messaging');
    await expect(tools.get('session_send')!.execute('test', { mode: 'review' })).rejects.toThrow(/modes/);
    await tools.get('codex_desktop_threads')!.execute('test', { mode: 'history' });
    expect(manager.codexDesktopThreads).toHaveBeenCalled();
    useProfile({ engines: ['claude'], features: { autoloop: false } });
    const workflow = toolsFor({} as SessionManager).get('workflow_start')!;
    await expect(workflow.execute('test', { spec: { nodes: [{ kind: 'autoloop' }] } })).rejects.toThrow(/autoloop/);
  });

  it('refuses to hand work to an unfiltered or differently configured shared manager', async () => {
    useProfile();
    const probe = (policy?: unknown) =>
      discoverSharedClawServer({
        env: {},
        readToken: () => undefined,
        fetch: async () => Response.json({ ok: true, tools: [], deployment: policy }),
      });
    await expect(probe()).rejects.toThrow(/deployment mismatch/);
    await expect(probe({ engines })).rejects.toThrow(/deployment mismatch/);
    await expect(probe(profile)).resolves.toMatchObject({ tools: [] });
  });
});

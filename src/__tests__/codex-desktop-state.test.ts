import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CodexDesktopRolloutTailer,
  DesktopReceiptStore,
  canonicalizeDesktopPath,
  desktopCodexHome,
  formatDesktopFileReferencePrompt,
  listDesktopMcpConfig,
  listDesktopPlugins,
  listDesktopSkills,
  loadDesktopModelCatalog,
  matchDesktopProject,
  parseDesktopModelsFromTools,
  readDesktopThreadRecord,
  readLastTurnPermissions,
  readDesktopThreadsFromDb,
  readNativeThreadGoal,
  readSubAgentSpawnEdges,
  stripWinExtendedPrefix,
  type DesktopDeliveryReceipt,
  type DesktopRolloutEvent,
} from '../codex-desktop-state.js';

const roots: string[] = [];
function fixture(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'clawo-desktop-state-'));
  roots.push(dir);
  return dir;
}
function file(home: string, relative: string, content: string | Buffer): string {
  const target = path.join(home, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}
function line(type: string, payload: Record<string, unknown>, timestamp = '2026-01-01T00:00:00.000Z'): string {
  return `${JSON.stringify({ timestamp, type, payload })}\n`;
}
const require = createRequire(import.meta.url);
interface FixtureDb {
  exec(sql: string): void;
  close(): void;
}
let Sqlite: { DatabaseSync: new (file: string) => FixtureDb } | undefined;
try {
  Sqlite = require('node:sqlite') as typeof Sqlite;
} catch {
  /* Node builds without SQLite test the fallback. */
}
function database(home: string, sql: string): void {
  if (!Sqlite) throw new Error('SQLite fixture unavailable');
  const db = new Sqlite.DatabaseSync(path.join(home, 'state_5.sqlite'));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Desktop local paths', () => {
  it('uses CODEX_HOME without reading the live home', () => {
    const before = process.env.CODEX_HOME;
    const home = fixture();
    process.env.CODEX_HOME = home;
    try {
      expect(desktopCodexHome()).toBe(home);
    } finally {
      if (before === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = before;
    }
  });
  it('strips Windows extended path prefixes including UNC', () => {
    expect(stripWinExtendedPrefix('\\\\?\\C:\\repo')).toBe('C:\\repo');
    expect(stripWinExtendedPrefix('\\\\?\\UNC\\server\\repo')).toBe('\\\\server\\repo');
    expect(stripWinExtendedPrefix('/tmp/repo')).toBe('/tmp/repo');
  });
  it('matches a unique saved local root exactly and fails closed', () => {
    const cwd = fixture();
    const child = path.join(cwd, 'child');
    mkdirSync(child);
    const project = {
      projectId: 'one',
      projectKind: 'local',
      hostId: 'local',
      path: cwd,
      label: 'repo',
      isGitRepository: false,
    };
    expect(matchDesktopProject([project], path.join(cwd, 'child', '..'))).toEqual(project);
    expect(matchDesktopProject([project], child)).toBeUndefined();
    expect(matchDesktopProject([project], cwd, 'other')).toBeUndefined();
    expect(matchDesktopProject([project, { ...project, projectId: 'two' }], cwd)).toBeUndefined();
    expect(matchDesktopProject([project, { ...project, projectId: 'two' }], cwd, 'two')?.projectId).toBe('two');
    expect(matchDesktopProject([{ ...project, projectKind: 'remote' }], cwd)).toBeUndefined();
    expect(matchDesktopProject([{ ...project, hostId: 'remote' }], cwd)).toBeUndefined();
    expect(matchDesktopProject([{ ...project, saved: false }], cwd)).toBeUndefined();
    expect(canonicalizeDesktopPath('relative')).toBeUndefined();
    expect(canonicalizeDesktopPath('https://example.com/repo')).toBeUndefined();
    expect(canonicalizeDesktopPath(path.join(cwd, 'missing'))).toBeUndefined();
  });
});

describe('Desktop SQLite metadata (fixture databases only)', () => {
  it('gracefully handles missing and corrupt databases', () => {
    const home = fixture();
    expect(readDesktopThreadsFromDb(home)).toEqual([]);
    file(home, 'state_5.sqlite', 'not a database');
    expect(readDesktopThreadRecord('missing', home)).toBeUndefined();
    expect(readNativeThreadGoal('missing', home)).toBeUndefined();
    expect(readSubAgentSpawnEdges('missing', home)).toEqual([]);
  });
  it.skipIf(!Sqlite)('reads camelcase thread records and native goals without modifying the database', () => {
    const home = fixture();
    database(
      home,
      `
      CREATE TABLE threads (id TEXT, title TEXT, cwd TEXT, model TEXT, reasoning_effort TEXT, rollout_path TEXT, archived INTEGER, project_id TEXT, created_at INTEGER, updated_at INTEGER);
      INSERT INTO threads VALUES ('thread-one','Fixture title','/fixture/repo','gpt-fixture','high','/fixture/rollout.jsonl',0,'project-one',1,2);
      CREATE TABLE thread_goals (id TEXT, thread_id TEXT, objective TEXT, status TEXT, token_budget INTEGER, tokens_used INTEGER, time_used_seconds INTEGER, created_at INTEGER, updated_at INTEGER);
      INSERT INTO thread_goals VALUES ('goal-one','thread-one','Fixture goal','active',1000,25,8,1,2);
    `,
    );
    const before = readFileSync(path.join(home, 'state_5.sqlite'));
    expect(readDesktopThreadRecord('thread-one', home)).toMatchObject({
      id: 'thread-one',
      title: 'Fixture title',
      cwd: '/fixture/repo',
      model: 'gpt-fixture',
      effort: 'high',
      archived: false,
      projectId: 'project-one',
      rolloutPath: '/fixture/rollout.jsonl',
    });
    expect(readNativeThreadGoal('thread-one', home)).toEqual({
      id: 'goal-one',
      threadId: 'thread-one',
      objective: 'Fixture goal',
      status: 'active',
      tokenBudget: 1000,
      tokensUsed: 25,
      timeUsedSeconds: 8,
      createdAt: 1,
      updatedAt: 2,
      source: 'codex-desktop',
      readOnly: true,
    });
    expect(readNativeThreadGoal('different', home)).toBeUndefined();
    expect(readFileSync(path.join(home, 'state_5.sqlite'))).toEqual(before);
    // Windows permits cleanup only once every synchronous read connection has closed.
    rmSync(path.join(home, 'state_5.sqlite'));
  });
  it.skipIf(!Sqlite)('walks a cyclic spawn graph once per child and includes rollout-only edges', () => {
    const home = fixture();
    database(
      home,
      `CREATE TABLE subagent_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT, spawn_call_id TEXT);
      INSERT INTO subagent_spawn_edges VALUES ('root','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','a'),('root','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','a'),('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','b'),('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','root','c');`,
    );
    file(
      home,
      'sessions/2026/01/01/rollout-01-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jsonl',
      line('response_item', { type: 'subagent_activity', agent_thread_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc' }),
    );
    expect(readSubAgentSpawnEdges('root', home).map((e) => e.childThreadId)).toEqual([
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'cccccccc-cccc-cccc-cccc-cccccccccccc',
    ]);
  });
});

describe('Desktop rollout tail (fixture files only)', () => {
  it('indexes full delegation evidence and separates the actual turn permissions from later settings', () => {
    const home = fixture();
    const prompt = 'x'.repeat(21000);
    const rollout = file(
      home,
      'rollout.jsonl',
      line('turn_context', {
        turn_id: 'first',
        sandbox_policy: { type: 'workspace-write' },
        approval_policy: 'on-request',
        active_permission_profile: { id: ':workspace' },
      }) +
        line('response_item', {
          type: 'function_call_output',
          namespace: 'codex_app',
          name: 'create_thread',
          output:
            '<codex_delegation><source_thread_id>source</source_thread_id><input>' +
            prompt +
            '</input></codex_delegation>',
        }) +
        line('event_msg', { type: 'task_complete', turn_id: 'first' }),
    );
    const tail = new CodexDesktopRolloutTailer('thread-1', { codexHome: home, file: rollout, watch: false });
    tail.poll();
    const first = tail.turnEvidence('first')!;
    expect(first.delegation).toMatchObject({
      tool: 'create_thread',
      sourceThreadId: 'source',
      promptHash: expect.any(String),
    });
    expect(JSON.stringify(first)).not.toContain(prompt);
    expect(first.permissions).toEqual({
      turnId: 'first',
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      profile: ':workspace',
    });
    appendFileSync(
      rollout,
      line('turn_context', {
        turn_id: 'next',
        sandbox_policy: { type: 'danger-full-access' },
        approval_policy: 'never',
      }),
    );
    tail.poll();
    expect(tail.turnEvidence('first')).toEqual(first);
    const latest = readLastTurnPermissions({ id: 'thread-1', cwd: home, title: 'fixture', rolloutPath: rollout });
    expect(latest).toMatchObject({ turnId: 'next', sandbox: 'danger-full-access', approvalPolicy: 'never' });
    expect(tail.snapshot().lastTurnPermissions).toEqual(latest);
  });
  it('seeds history without unsolicited completion and handles split UTF-8 plus torn JSON lines', () => {
    const home = fixture();
    const rollout = file(
      home,
      'rollout.jsonl',
      line('session_meta', { id: 'root', cwd: '/fixture/repo' }) +
        line('turn_context', { model: 'gpt-fixture', effort: 'high', turn_id: 'old' }) +
        line('event_msg', { type: 'task_complete', turn_id: 'old' }),
    );
    const tail = new CodexDesktopRolloutTailer('root', { codexHome: home, file: rollout, watch: false });
    const events: DesktopRolloutEvent[] = [];
    tail.on('event', (event: DesktopRolloutEvent) => events.push(event));
    tail.poll();
    expect(events).toEqual([]);
    expect(tail.snapshot()).toMatchObject({
      model: 'gpt-fixture',
      effort: 'high',
      cwd: '/fixture/repo',
      lastTurnId: 'old',
    });
    appendFileSync(rollout, line('event_msg', { type: 'task_started', turn_id: 'new' }));
    tail.poll();
    const bytes = Buffer.from(line('event_msg', { type: 'agent_message', message: 'hello 🙂 中文', turn_id: 'new' }));
    const split = bytes.indexOf(Buffer.from('🙂')) + 2;
    appendFileSync(rollout, bytes.subarray(0, split));
    tail.poll();
    expect(events.map((e) => e.type)).toEqual(['task_started']);
    appendFileSync(rollout, bytes.subarray(split, bytes.length - 1));
    tail.poll();
    expect(events).toHaveLength(1);
    appendFileSync(rollout, '\n');
    tail.poll();
    expect(events[1]).toMatchObject({ type: 'agent_message', turnId: 'new', payload: { message: 'hello 🙂 中文' } });
    expect(tail.snapshot().rolloutOffset).toBe(readFileSync(rollout).length);
    const snapshot = tail.snapshot();
    snapshot.totals.input = 999;
    expect(tail.snapshot().totals.input).toBe(0);
    tail.stop();
  });
  it('keeps an initially torn historical completion historical when its newline arrives later', () => {
    const home = fixture();
    const old = line('event_msg', { type: 'task_complete', turn_id: 'old' });
    const rollout = file(home, 'rollout.jsonl', old.slice(0, -1));
    const tail = new CodexDesktopRolloutTailer('root', { codexHome: home, file: rollout, watch: false });
    const events: DesktopRolloutEvent[] = [];
    tail.on('event', (e: DesktopRolloutEvent) => events.push(e));
    tail.poll();
    appendFileSync(rollout, '\n' + line('event_msg', { type: 'task_started', turn_id: 'new' }));
    tail.poll();
    expect(events.map((e) => e.type)).toEqual(['task_started']);
    expect(tail.snapshot().history[0]).toMatchObject({ type: 'task_complete', historical: true });
    tail.stop();
  });
  it('normalizes raw records, completes one turn, and never double-counts reasoning tokens', () => {
    const home = fixture();
    const rollout = file(home, 'rollout.jsonl', '');
    const tail = new CodexDesktopRolloutTailer('root', { codexHome: home, file: rollout });
    tail.poll();
    const events: DesktopRolloutEvent[] = [];
    tail.on('event', (event: DesktopRolloutEvent) => events.push(event));
    appendFileSync(
      rollout,
      [
        line('turn_context', { turn_id: 'turn', model: 'gpt-fixture' }),
        line('event_msg', { type: 'task_started', turn_id: 'turn' }),
        line('event_msg', {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 20,
              output_tokens: 30,
              reasoning_output_tokens: 10,
            },
            model_context_window: 200000,
          },
        }),
        line('response_item', { type: 'function_call', name: 'test', call_id: 'call', arguments: '{}' }),
        line('response_item', { type: 'function_call_output', call_id: 'call', output: 'done' }),
        line('response_item', { type: 'subagent_activity', agent_thread_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }),
        line('compacted', { message: 'summary' }),
        line('event_msg', { type: 'thread_goal_updated' }),
        line('event_msg', { type: 'task_complete', turn_id: 'turn' }),
      ].join(''),
    );
    tail.poll();
    expect(events.map((e) => e.type)).toEqual([
      'task_started',
      'token_count',
      'tool_call',
      'tool_result',
      'subagent_activity',
      'compacted',
      'thread_goal_updated',
      'task_complete',
    ]);
    expect(tail.snapshot()).toMatchObject({
      totals: { input: 100, cached: 20, output: 30 },
      contextWindow: 200000,
      lastTurnId: 'turn',
    });
    expect(tail.snapshot().currentTurnId).toBeUndefined();
    expect(tail.snapshot(false)).toEqual({ ...tail.snapshot(), history: [] });
    expect(tail.snapshot().history.length).toBeGreaterThan(0);
    tail.stop();
  });
  it('recovers after inode rotation and truncation, retaining byte correctness', () => {
    const home = fixture();
    const rollout = file(home, 'rollout.jsonl', '');
    const tail = new CodexDesktopRolloutTailer('root', { codexHome: home, file: rollout, watch: false });
    tail.poll();
    const events: DesktopRolloutEvent[] = [];
    tail.on('event', (e: DesktopRolloutEvent) => events.push(e));
    appendFileSync(rollout, line('event_msg', { type: 'task_started', turn_id: 'first' }));
    tail.poll();
    renameSync(rollout, `${rollout}.old`);
    writeFileSync(rollout, line('event_msg', { type: 'task_started', turn_id: 'second' }));
    tail.poll();
    writeFileSync(rollout, '');
    tail.poll();
    appendFileSync(rollout, line('event_msg', { type: 'turn_aborted', turn_id: 'second' }));
    tail.poll();
    expect(events.map((e) => e.payload.turn_id)).toEqual(['first', 'second', 'second']);
    tail.stop();
  });
  it('detects truncate-and-regrow and does not replay copied history after rotation', () => {
    const home = fixture();
    const old = line('event_msg', { type: 'task_complete', turn_id: 'old' });
    const rollout = file(home, 'rollout.jsonl', old);
    const tail = new CodexDesktopRolloutTailer('root', { codexHome: home, file: rollout, watch: false });
    const events: DesktopRolloutEvent[] = [];
    tail.on('event', (e: DesktopRolloutEvent) => events.push(e));
    tail.poll();
    renameSync(rollout, `${rollout}.old`);
    writeFileSync(rollout, old + line('event_msg', { type: 'task_started', turn_id: 'new' }));
    tail.poll();
    expect(events.map((e) => e.type)).toEqual(['task_started']);
    writeFileSync(
      rollout,
      line('event_msg', { type: 'task_started', turn_id: 'replacement' }) +
        line('event_msg', { type: 'task_complete', turn_id: 'replacement' }),
    );
    tail.poll();
    expect(events.map((e) => e.payload.turn_id)).toEqual(['new', 'replacement', 'replacement']);
    tail.stop();
  });
  it('reads unique recursive child usage without reasoning added twice', () => {
    const home = fixture();
    const childId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const rollout = file(
      home,
      'sessions/2026/01/01/rollout-01-root.jsonl',
      line('response_item', { type: 'subagent_activity', agent_thread_id: childId }) +
        line('response_item', { type: 'subagent_activity', agent_thread_id: childId }),
    );
    file(
      home,
      `sessions/2026/01/01/rollout-01-${childId}.jsonl`,
      line('turn_context', { model: 'child-model' }) +
        line('event_msg', {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 5, output_tokens: 4, reasoning_output_tokens: 2 } },
        }),
    );
    const tail = new CodexDesktopRolloutTailer('root', { codexHome: home, file: rollout });
    tail.poll();
    expect(tail.snapshot().subAgentTotals).toEqual({ input: 5, cached: 0, output: 4 });
    expect(tail.snapshot().subAgents).toHaveLength(1);
    tail.stop();
  });
  it('start/stop are idempotent and do not keep polling after stop', () => {
    const home = fixture();
    const rollout = file(home, 'rollout.jsonl', '');
    const tail = new CodexDesktopRolloutTailer('root', { codexHome: home, file: rollout, watch: false });
    tail.start();
    tail.start();
    tail.stop();
    tail.stop();
    expect(tail.snapshot().rolloutOffset).toBe(0);
  });
});

describe('Desktop metadata catalogs', () => {
  it('reads the current host description and intersects effort choices with the native thinking enum', () => {
    const home = fixture();
    file(home, 'models_cache.json', JSON.stringify({ models: [{ slug: 'stale' }] }));
    const models = loadDesktopModelCatalog(
      [
        {
          name: 'send_message_to_thread',
          inputSchema: {
            properties: {
              model: {
                description:
                  'Codex only. This host supports gpt-6.3-astra (Example, nested (chat)., efforts low, xhigh, ultra, persistent), gpt-6-chat-thinking (Chat, efforts none, high). Other hosts check support at creation.',
              },
              thinking: { enum: ['none', 'low', 'xhigh', 'high', 'ultra'] },
            },
          },
        },
      ],
      home,
    );
    expect(models).toMatchObject([
      { id: 'gpt-6.3-astra', source: 'desktop-tools', supportedReasoningEfforts: ['low', 'xhigh', 'ultra'] },
      { id: 'gpt-6-chat-thinking', supportedReasoningEfforts: ['none', 'high'] },
    ]);
  });
  it('uses the custom catalog before stale cache when tools omit the model list', () => {
    const home = fixture();
    file(home, 'config.toml', "model_catalog_json = 'catalog.json'\n");
    file(home, 'models_cache.json', JSON.stringify({ models: [{ slug: 'stale' }] }));
    file(
      home,
      'catalog.json',
      JSON.stringify({
        models: [
          {
            slug: 'host-model',
            visibility: 'list',
            default_reasoning_level: 'high',
            supported_reasoning_levels: [{ effort: 'high' }, { effort: 'persistent' }],
          },
          { slug: 'private-review', visibility: 'hide' },
        ],
      }),
    );
    const tools = [
      { inputSchema: { properties: { model: { description: 'Codex only.' }, thinking: { enum: ['high'] } } } },
    ];
    expect(loadDesktopModelCatalog(tools, home)).toMatchObject([
      {
        id: 'host-model',
        source: 'model-catalog',
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: ['high'],
      },
    ]);
  });
  it('extracts dynamic model catalogs and lets live availability override cached models', () => {
    const home = fixture();
    file(
      home,
      'models_cache.json',
      JSON.stringify({
        models: [
          {
            slug: 'fixture-model',
            display_name: 'Fixture Model',
            default_reasoning_effort: 'high',
            context_window: 12345,
            supported_reasoning_efforts: [{ reasoning_effort: 'high' }],
          },
          { slug: 'old-unavailable' },
        ],
      }),
    );
    const tools = [{ name: 'send', inputSchema: { properties: { model: { enum: ['fixture-model'] } } } }];
    expect(parseDesktopModelsFromTools(tools).map((m) => m.id)).toEqual(['fixture-model']);
    expect(loadDesktopModelCatalog(tools, home)).toEqual([
      {
        id: 'fixture-model',
        displayName: 'Fixture Model',
        description: undefined,
        supportedReasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        contextWindow: 12345,
        source: 'desktop-tools',
      },
    ]);
    expect(loadDesktopModelCatalog(undefined, home)).toHaveLength(2);
    expect(
      parseDesktopModelsFromTools([{ description: 'Available models: fixture-one (low/high), fixture-two (medium)' }]),
    ).toMatchObject([
      { id: 'fixture-one', supportedReasoningEfforts: ['low', 'high'] },
      { id: 'fixture-two', supportedReasoningEfforts: ['medium'] },
    ]);
  });
  it('parses the native calling-host model description and excludes stale cache-only availability', () => {
    const home = fixture();
    file(
      home,
      'models_cache.json',
      JSON.stringify({
        models: [
          { slug: 'stale-cache-only', supported_reasoning_efforts: ['stale-effort'] },
          { slug: 'gpt-6.2-sol', supported_reasoning_efforts: ['stale-effort'], context_window: 400000 },
        ],
      }),
    );
    const tools = [
      {
        name: 'send_message',
        inputSchema: {
          type: 'object',
          properties: {
            model: {
              type: 'string',
              description:
                'Models and supported reasoning efforts on the calling host: gpt-6.2-sol (Fast, go-to model for coding and everyday work.; supported reasoning efforts: low, medium, high, xhigh, max, ultra), gpt-6.2-astra (Our most capable model for complex coding and professional work.; supported reasoning efforts: low, medium, high, xhigh, max, ultra), gpt-6-chat-thinking (gpt-6-chat-thinking; supported reasoning efforts: none, high)',
            },
          },
        },
      },
    ];
    const models = loadDesktopModelCatalog(tools, home);
    expect(models.map((m) => m.id)).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-chat-thinking']);
    expect(models[0]).toMatchObject({
      description: 'Fast, go-to model for coding and everyday work.',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      contextWindow: 400000,
      source: 'desktop-tools',
    });
    expect(models[1].description).toBe('Our most capable model for complex coding and professional work.');
    expect(models[2].supportedReasoningEfforts).toEqual(['none', 'high']);
    expect(JSON.stringify(models)).not.toContain('stale-cache-only');
    expect(JSON.stringify(models)).not.toContain('stale-effort');
  });
  it('lists skills, distinguishes installed plugins from enabled config, and never returns MCP secrets', () => {
    const home = fixture();
    const cwd = fixture();
    const skill = file(
      home,
      'skills/demo/SKILL.md',
      '---\nname: fixture-skill\ndescription: Fixture skill\n---\nInstructions.',
    );
    file(
      home,
      'plugins/installed_plugins.json',
      JSON.stringify({ plugins: { 'demo@fixtures': [{ installPath: '/fixture/plugin' }] } }),
    );
    file(home, 'plugins/cache/fixtures/cached/1/plugin.json', JSON.stringify({ name: 'cached-plugin' }));
    const config = `
[[skills.config]]
path = ${JSON.stringify(path.dirname(skill))}
enabled = false
[plugins."demo@fixtures"]
enabled = false
[plugins."config-only@fixtures"]
enabled = true
[mcp_servers."fixture-server"]
command = "fixture-mcp"
args = ["--token", "TOP_SECRET_ARGS"]
env = { API_TOKEN = "TOP_SECRET_ENV" }
http_headers = { Authorization = "TOP_SECRET_HEADER" }
[mcp_servers."fixture-server".env]
OTHER_TOKEN = "TOP_SECRET_ENV_NESTED"
[mcp_servers.remote]
url = "https://user:TOP_SECRET_PASSWORD@example.com/mcp?token=TOP_SECRET_QUERY"
[mcp_servers.remote.env_http_headers]
Authorization = "TOP_SECRET_HEADER_ENV"
`;
    file(home, 'config.toml', config);
    expect(listDesktopSkills(cwd, home)).toContainEqual({
      name: 'fixture-skill',
      description: 'Fixture skill',
      path: skill,
      enabled: false,
      source: 'user',
    });
    expect(listDesktopPlugins(home)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'demo@fixtures', installed: true, enabled: false }),
        expect.objectContaining({ id: 'cached-plugin', installed: true }),
        expect.objectContaining({ id: 'config-only@fixtures', installed: false, enabled: true }),
      ]),
    );
    const servers = listDesktopMcpConfig(cwd, home);
    expect(servers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'fixture-server',
          command: 'fixture-mcp',
          envKeys: ['API_TOKEN', 'OTHER_TOKEN'],
          headerKeys: ['Authorization'],
          runtimeStatus: 'unknown',
        }),
        expect.objectContaining({ name: 'remote', url: 'https://example.com/mcp', runtimeStatus: 'unknown' }),
      ]),
    );
    expect(JSON.stringify(servers)).not.toContain('TOP_SECRET');
    expect(JSON.stringify(servers)).not.toContain('args');
  });
  it('validates absolute file references, explicitly as prompt text rather than native images', () => {
    const home = fixture();
    const image = file(home, 'image.png', Buffer.from([1, 2]));
    const prompt = formatDesktopFileReferencePrompt('Inspect', { filePaths: [image], imagePaths: [image] });
    expect(prompt).toContain('not native file attachments or native image payloads');
    expect(prompt).toContain(JSON.stringify(image));
    expect(() => formatDesktopFileReferencePrompt('Inspect', { filePaths: ['relative.txt'] })).toThrow(
      'absolute existing file',
    );
    expect(() => formatDesktopFileReferencePrompt('Inspect', { filePaths: [home] })).toThrow('absolute existing file');
    expect(() => formatDesktopFileReferencePrompt('Inspect', { imagePaths: [path.join(home, 'missing')] })).toThrow(
      'absolute existing file',
    );
  });
});

describe('Durable Desktop receipt store', () => {
  it('merges stores under the file lock, survives reopen and strips raw content and secrets', () => {
    const home = fixture();
    const target = path.join(home, 'nested', 'receipts.json');
    const first = new DesktopReceiptStore(target);
    const second = new DesktopReceiptStore(target);
    const a: DesktopDeliveryReceipt = {
      deliveryId: 'a',
      requestId: 'request-a',
      threadId: 'thread',
      promptHash: 'sha256',
      createdAt: '2026-01-01T00:00:00Z',
      deliveryStatus: 'prepared',
      state: 'dispatched',
      preSendTurnIds: ['old'],
      model: 'fixture',
    };
    first.put({
      ...a,
      prompt: 'TOP_SECRET_PROMPT',
      headers: { Authorization: 'TOP_SECRET_TOKEN' },
      outcome: { response: 'TOP_SECRET_RESPONSE' },
    } as DesktopDeliveryReceipt);
    second.put({ deliveryId: 'b', createdAt: a.createdAt, deliveryStatus: 'pending_creation' });
    first.patch('a', { deliveryStatus: 'accepted', turnId: 'new' });
    expect(new DesktopReceiptStore(target).list()).toHaveLength(2);
    expect(second.findRequest('request-a')).toMatchObject({
      deliveryId: 'a',
      deliveryStatus: 'accepted',
      turnId: 'new',
      state: 'dispatched',
      preSendTurnIds: ['old'],
      model: 'fixture',
    });
    expect(second.get('unknown')).toBeUndefined();
    expect(second.patch('unknown', {})).toBeUndefined();
    expect(readFileSync(target, 'utf8')).not.toContain('TOP_SECRET');
    expect(readFileSync(target, 'utf8')).not.toContain('Authorization');
  });
  it('fails closed on corrupt durable state instead of dropping an existing delivery', () => {
    const home = fixture();
    const target = file(home, 'receipts.json', '{broken');
    const store = new DesktopReceiptStore(target);
    expect(() => store.list()).toThrow('receipt store is invalid');
    expect(() => store.put({ deliveryId: 'new', createdAt: '2026-01-01', deliveryStatus: 'prepared' })).toThrow(
      'receipt store is invalid',
    );
    expect(readFileSync(target, 'utf8')).toBe('{broken');
  });
  it('uses the isolated state directory environment override', () => {
    const home = fixture();
    const before = process.env.CLAWO_CODEX_DESKTOP_STATE_DIR;
    process.env.CLAWO_CODEX_DESKTOP_STATE_DIR = home;
    try {
      const store = new DesktopReceiptStore();
      expect(store.file).toBe(path.join(home, 'codex-desktop-receipts.json'));
    } finally {
      if (before === undefined) delete process.env.CLAWO_CODEX_DESKTOP_STATE_DIR;
      else process.env.CLAWO_CODEX_DESKTOP_STATE_DIR = before;
    }
  });
});

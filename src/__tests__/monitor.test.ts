import { describe, it, vi, expect, afterEach } from 'vitest';
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type AddressInfo } from 'node:net';
import { HistoryIndex, desktopDetail, parseLocalHistory, clean, type Entry } from '../dashboard/history.js';
import { Monitor } from '../dashboard/monitor-service.js';
import { EmbeddedServer } from '../embedded-server.js';
import type { SessionManager } from '../session-manager.js';

const dirs: string[] = [];
function setup(engines = ['claude', 'agy', 'codex-desktop']) {
  const root = mkdtempSync(join(tmpdir(), 'clawo-monitor-'));
  dirs.push(root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, '.claude'));
  vi.stubEnv('CLAWO_DEPLOYMENT', join(root, 'profile.json'));
  writeFileSync(join(root, 'profile.json'), JSON.stringify({ engines, features: { ultraapp: false } }));
  return { root, index: new HistoryIndex(root, join(root, '.codex')) };
}
function put(path: string, rows: unknown[]) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function host() {
  return {
    listPersistedSessions: () => [],
    monitorSessions: () => [],
    monitorMessages: () => [],
    workflowList: () => [],
    workflowStatus: vi.fn(),
    getRunLedger: () => ({ rows: [], summary: {} }),
    codexDesktopThreads: vi.fn(async () => ({
      threads: [
        { kind: 'codex', id: 'private-relay', title: 'internal' },
        { kind: 'codex', id: 'thread', status: 'active', title: 'Workspace', updatedAt: 1700000000, cwd: '/repo' },
      ],
    })),
    codexDesktopRead: vi.fn(async () => ({ turns: [{ id: '1', items: [{ type: 'agentMessage', text: 'answer' }] }] })),
  };
}
const relay = () => ({ configured: true, connected: true, executorThreadId: 'private-relay' });
function mcpLog() {
  const { root, index } = setup();
  const file = join(root, '.codex', 'sessions', 'thread.jsonl');
  vi.spyOn(index, 'codex').mockResolvedValue([
    {
      path: file,
      root: dirname(file),
      entry: {
        key: 'codex-desktop:thread',
        nativeId: 'thread',
        engine: 'codex-desktop',
        name: 'Caller',
        source: 'local',
        cwd: '/repo',
        state: 'history',
        updated: Date.now(),
      },
    },
  ]);
  const child = (id: string) =>
    put(join(root, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      { type: 'USER_INPUT', content: 'ping' },
      { type: 'PLANNER_RESPONSE', content: 'pong' },
    ]);
  const time = Date.now() + 5000;
  const event = (tool: string, offset: number, result: Record<string, unknown> = {}, server = 'clawo') => ({
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: 'thread',
      started_at_ms: time + offset - 10,
      completed_at_ms: time + offset,
      item: {
        type: 'McpToolCall',
        status: 'completed',
        server,
        tool,
        arguments: { name: 'worker' },
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }) }] },
      },
    },
  });
  const turn = (offset: number) => ({
    session: 'worker',
    engine: 'agy',
    cwd: '/repo',
    turn: 1,
    ts: new Date(time + offset - 1).toISOString(),
    tokensIn: 8,
    tokensOut: 4,
    cachedTokens: 0,
    costUsd: 0.02,
    ok: true,
  });
  return { file, index, child, event, turn, time };
}
describe('monitor projections', () => {
  it('serves the local index and a native detail while the live thread list is still running', async () => {
    const { file, index } = mcpLog();
    put(file, [
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 17 } } } },
    ]);
    const service = host();
    const threads = await service.codexDesktopThreads();
    let finish!: (value: typeof threads) => void;
    const live = new Promise<typeof threads>((resolve) => {
      finish = resolve;
    });
    service.codexDesktopThreads.mockClear().mockReturnValueOnce(live);
    const m = new Monitor(service as unknown as SessionManager, index, relay);
    const first = await m.snapshot(false, false);
    expect(first.refreshing).toBe(true);
    expect(first.entries[0].source).toBe('local');
    const joined = m.snapshot();
    const page = await m.detail('codex-desktop:thread');
    expect(page?.items[0].text).toBe('answer');
    expect(page?.metrics?.tokens).toBe(17);
    finish(threads);
    const refreshed = await joined;
    expect(refreshed.refreshing).toBe(false);
    expect(refreshed.entries[0]).toMatchObject({ source: 'desktop', state: 'active' });
    expect(service.codexDesktopThreads).toHaveBeenCalledTimes(1);
    expect(service.codexDesktopThreads).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'history', source: 'codex', hostId: 'local' }),
    );
    await m.detail('codex-desktop:thread');
    await m.detail('codex-desktop:thread');
    expect(service.codexDesktopRead).toHaveBeenCalledTimes(3);
  });
  it('shares identical in-flight reads and starts distinct cursors in parallel without blocking on a new index', async () => {
    const { index } = setup();
    const service = host();
    const answer = await service.codexDesktopRead();
    let release!: (value: typeof answer) => void;
    const gate = new Promise<typeof answer>((resolve) => {
      release = resolve;
    });
    service.codexDesktopRead.mockClear().mockReturnValue(gate);
    const m = new Monitor(service as unknown as SessionManager, index, relay);
    await m.snapshot();
    const key = 'codex-desktop:thread';
    const result = Promise.all([
      m.detail(key),
      m.detail(key),
      m.detail(key, 'items:more'),
      m.detail(key, 'native:more'),
    ]);
    expect(service.codexDesktopRead).toHaveBeenCalledTimes(3);
    release(answer);
    expect((await result).every((d) => d?.items[0].text === 'answer')).toBe(true);
    expect(service.codexDesktopThreads).toHaveBeenCalledTimes(1);
  });
  it('invalidates a stable page on append or explicit refresh and retries a failed live read', async () => {
    const { file, index } = mcpLog();
    put(file, [{ type: 'event_msg', payload: { type: 'agent_message', message: 'old' } }]);
    const service = host();
    service.codexDesktopThreads.mockResolvedValue({ threads: [] });
    service.codexDesktopRead.mockRejectedValueOnce(new Error('offline'));
    const m = new Monitor(service as unknown as SessionManager, index, relay);
    const key = 'codex-desktop:thread';
    await m.snapshot();
    expect((await m.detail(key))?.warning).toBeTruthy();
    expect((await m.detail(key))?.items[0].text).toBe('answer');
    await m.detail(key);
    expect(service.codexDesktopRead).toHaveBeenCalledTimes(2);
    appendFileSync(file, '{}\n');
    await m.detail(key);
    expect(service.codexDesktopRead).toHaveBeenCalledTimes(3);
    await m.snapshot(true);
    await m.detail(key);
    expect(service.codexDesktopRead).toHaveBeenCalledTimes(4);
  });
  it('joins a stopped MCP child to its Desktop caller and native transcript, keeping a reused name separate', async () => {
    const { file, index, child, event, turn, time } = mcpLog();
    child('first');
    child('second');
    put(file, [
      event('session_start', 0, { engine: 'agy', created: time, stats: { sessionId: 'temporary' } }),
      event('session_send', 20, { sessionId: 'first', output: 'private answer' }),
      event('session_send', 40, { sessionId: 'first' }),
      event('session_stop', 60),
      event('session_start', 80, { engine: 'agy', created: time + 80 }),
      event('session_send', 100, { sessionId: 'second' }),
      event('session_stop', 120),
    ]);
    const service = { ...host(), getRunLedger: () => ({ rows: [turn(-1000), turn(20), turn(40), turn(100)] }) };
    const m = new Monitor(service as unknown as SessionManager, index, relay);
    const { entries } = await m.snapshot();
    expect(entries).toHaveLength(4);
    expect(entries.filter((e) => e.parent === 'codex-desktop:thread')).toHaveLength(2);
    expect(entries.find((e) => e.key === 'agy:first')).toMatchObject({
      name: 'worker',
      source: 'local',
      relation: 'MCP 调用',
      state: 'done',
      tokens: 24,
      cost: 0.04,
      turns: 2,
    });
    expect(entries.find((e) => e.key === 'agy:second')).toMatchObject({ tokens: 12, turns: 1 });
    expect(entries.find((e) => e.key === 'ledger:worker')?.parent).toBeUndefined();
    expect((await m.detail('ledger:worker'))?.items).toHaveLength(1);
    expect((await m.detail('agy:first'))?.items.map((i) => i.text)).toEqual(['ping', 'pong']);
    expect(JSON.stringify(entries)).not.toContain('private answer');
  });
  it('ignores quoted, failed and unrelated calls, then detects an appended receipt without a ledger or import', async () => {
    const { file, index, child, event } = mcpLog();
    child('native');
    const send = event('session_send', 40, { sessionId: 'native' });
    put(file, [
      { type: 'event_msg', payload: { type: 'user_message', message: JSON.stringify(send) } },
      { ...send, payload: { ...send.payload, thread_id: 'different' } },
      event('session_send', 10, { sessionId: 'native' }, 'other'),
      event('session_send', 20, { sessionId: 'native', ok: false }),
      event('engine_quota', 30, { sessionId: 'native' }),
    ]);
    const m = new Monitor(host() as unknown as SessionManager, index, relay);
    const parent = async () => (await m.snapshot()).entries.find((e) => e.key === 'agy:native')?.parent;
    expect(await parent()).toBeUndefined();
    const row = JSON.stringify(send);
    appendFileSync(file, row.slice(0, 100));
    const now = vi.spyOn(Date, 'now');
    const start = Date.now();
    try {
      now.mockReturnValue(start + 15000);
      expect(await parent()).toBeUndefined();
      appendFileSync(file, row.slice(100) + '\n');
      now.mockReturnValue(start + 30000);
      expect(await parent()).toBe('codex-desktop:thread');
      put(file, []);
      now.mockReturnValue(start + 45000);
      expect(await parent()).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });
  it('uses the exact managed creation time and preserves explicit delegation over an MCP association', async () => {
    const { file, index, event, time } = mcpLog();
    put(file, [event('session_start', 0, { engine: 'agy', created: time })]);
    const worker = { name: 'worker', engine: 'agy', created: new Date(time).toISOString(), stats: {}, delegatedBy: '' };
    const service = {
      ...host(),
      monitorSessions: () =>
        [worker, { name: 'lead', engine: 'claude', stats: {} }].map((info) => ({ info, busy: false, updated: time })),
    };
    const m = new Monitor(service as unknown as SessionManager, index, relay);
    const find = async () => (await m.snapshot()).entries.find((e) => e.key === 'managed:worker');
    expect(await find()).toMatchObject({ parent: 'codex-desktop:thread', relation: 'MCP 调用' });
    worker.delegatedBy = 'lead';
    expect(await find()).toMatchObject({ parent: 'managed:lead', relation: '委派' });
    worker.delegatedBy = '';
    worker.created = new Date(time + 1).toISOString();
    expect((await find())?.parent).toBeUndefined();
  });
  it('finds older receipts across refreshes and links only the corresponding ledger turn when no transcript remains', async () => {
    const { file, index, event, turn } = mcpLog();
    put(file, [
      event('session_start', 0, { engine: 'agy' }),
      event('session_send', 20, { sessionId: 'past' }),
      ...Array.from({ length: 65 }, () => ({ message: 'x'.repeat(65536) })),
      event('session_stop', 30),
    ]);
    const service = { ...host(), getRunLedger: () => ({ rows: [turn(20), turn(90)] }) };
    const m = new Monitor(service as unknown as SessionManager, index, relay);
    const initial = await m.snapshot();
    expect(initial.entries.some((e) => e.parent)).toBe(false);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(initial.updated + 15000);
    try {
      const { entries } = await m.snapshot();
      const child = entries.find((e) => e.parent === 'codex-desktop:thread')!;
      expect(child).toMatchObject({ source: 'ledger', relation: 'MCP 调用', turns: 1, tokens: 12 });
      expect((await m.detail(child.key))?.items).toHaveLength(1);
      expect(entries.find((e) => e.key === 'ledger:worker')).toMatchObject({ turns: 1 });
    } finally {
      clock.mockRestore();
    }
  });
  it('preserves native model and reasoning on takeover and separates the next-send defaults', async () => {
    const { index } = setup(['codex-desktop']);
    const settings = { model: undefined as string | undefined, effort: 'auto' };
    let managed = false;
    const mock = {
      ...host(),
      codexDesktopThreads: async () => ({
        threads: [{ id: 'thread', kind: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'xhigh', status: 'idle' }],
      }),
      monitorSessions: () =>
        managed
          ? [
              {
                info: {
                  name: 'lead',
                  engine: 'codex-desktop',
                  claudeSessionId: 'thread',
                  cwd: '/repo',
                  stats: { tokensIn: 0, tokensOut: 0 },
                  reportedModel: 'gpt-5.5',
                  model: settings.model,
                },
                busy: false,
                updated: 1700000000000,
                effort: settings.effort,
              },
            ]
          : [],
    };
    const monitor = new Monitor(mock as unknown as SessionManager, index, relay);
    const thread = async () => (await monitor.snapshot()).entries[0];
    const native = { model: 'gpt-6.3-astra', effort: 'xhigh' };
    expect(await thread()).toMatchObject({ ...native, source: 'desktop' });
    managed = true;
    expect(await thread()).toMatchObject({ ...native, source: 'managed', managed: 'lead', sendEffort: undefined });
    settings.model = 'gpt-6.2-sol';
    settings.effort = 'medium';
    expect(await thread()).toMatchObject({ ...native, sendModel: settings.model, sendEffort: 'medium' });
  });
  it('merges desktop and managed identities and links delegated sessions without importing anything', async () => {
    const { index } = setup();
    const mock = host();
    const service = {
      ...mock,
      monitorSessions: () => [
        {
          info: {
            name: 'lead',
            engine: 'codex-desktop',
            cwd: '/repo',
            claudeSessionId: 'thread',
            stats: { tokensIn: 70, tokensOut: 20, cachedTokens: 32 },
          },
          updated: 1700000000000,
          busy: true,
        },
        {
          info: { name: 'worker', engine: 'claude', cwd: '/repo', delegatedBy: 'lead', stats: {} },
          updated: 1700000000000,
          busy: false,
        },
      ],
    };
    const m = new Monitor(service as unknown as SessionManager, index, relay);
    const { entries } = await m.snapshot();
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.managed === 'lead')).toMatchObject({
      key: 'codex-desktop:thread',
      name: 'Workspace',
      tokens: 90,
      state: 'active',
    });
    expect(entries.find((e) => e.managed === 'worker')).toMatchObject({
      parent: 'codex-desktop:thread',
      relation: '委派',
    });
    expect(await m.detail('codex-desktop:private-relay')).toBeUndefined();
    expect(await m.detail('../../config.json')).toBeUndefined();
    expect(mock.codexDesktopRead).not.toHaveBeenCalled();
    await m.detail('codex-desktop:thread', 'items:page-2');
    expect(mock.codexDesktopRead).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'thread', itemCursor: 'page-2', itemLimit: 100 }),
    );
  });
  it('presents chronological turns, both cursor types, and only visible output', () => {
    const d = desktopDetail({
      page: { nextCursor: 'older' },
      turns: [
        {
          items: [
            { type: 'reasoning', summary: 'private' },
            { type: 'agentMessage', text: 'reply' },
          ],
          nextItemCursor: 'fragment',
        },
        {
          items: [
            { type: 'userMessage', content: [{ type: 'text', text: 'start' }] },
            { type: 'commandExecution', command: 'git status', aggregatedOutput: 'clean', exitCode: 0 },
          ],
        },
      ],
    });
    expect(d.items.map((i) => i.kind)).toEqual(['user', 'tool', 'earlier', 'assistant']);
    expect(d.items[1].text).toContain('git status');
    expect(d.next).toBe('native:older');
    expect(d.items[2].id).toBe('items:fragment');
    expect(desktopDetail({ turnId: '1', items: [{ type: 'agentMessage', text: 'first' }] }).items[0].text).toBe(
      'first',
    );
    expect(JSON.stringify(d)).not.toContain('private');
    expect(clean('Bearer abcde https://localhost/?token=secretstr')).not.toContain('secretstr');
  });
  it('reads Claude role/tool records, paginates, de-duplicates usage and refuses an unrelated file', async () => {
    const { root, index } = setup(['claude']);
    const base = join(root, '.claude', 'projects', 'local');
    const block = {
      type: 'assistant',
      message: {
        id: 'id',
        model: 'example',
        usage: { input_tokens: 30, cache_read_input_tokens: 5, output_tokens: 8 },
        content: [
          { type: 'thinking', thinking: 'private' },
          { type: 'text', text: 'answer' },
        ],
      },
    };
    put(join(base, 'p.jsonl'), [
      { type: 'user', cwd: '/repo', message: { content: 'task' } },
      ...Array.from({ length: 75 }, () => ({ type: 'attachment', noise: 'a'.repeat(16000) })),
      block,
      block,
    ]);
    put(join(base, 'p', 'subagents', 'agent-a.jsonl'), [block]);
    const items = await index.claude();
    const first = items.find((x) => !x.entry.parent)!;
    expect(items.find((x) => x.entry.parent)?.entry.parent).toBe(first.entry.key);
    const detail = await index.detail(first);
    expect(detail.metrics?.tokens).toBe(43);
    expect(detail.next).toBeTruthy();
    expect((await index.detail(first, detail.next)).items[0]).toMatchObject({ kind: 'user', text: 'task' });
    expect(JSON.stringify(detail)).not.toContain('private');
    put(join(root, 'outside.jsonl'), [block]);
    await expect(index.detail({ ...first, path: join(root, 'outside.jsonl') })).rejects.toThrow(/已知目录/);
  });
  it('honours deployment settings and recognises CLI conversations and their children', async () => {
    const { root, index } = setup(['agy']);
    const child = '2b128808-aaaa-bbbb-cccc-123456789012';
    const log = (id: string) =>
      join(root, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    put(log('parent'), [
      { type: 'USER_INPUT', content: 'job' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        model: 'gemini',
        input_tokens: 21,
        output_tokens: 13,
        tool_calls: [{ name: 'invoke_subagent' }],
      },
      {
        type: 'GENERIC',
        source: 'MODEL',
        content: 'Created the following subagent: ' + JSON.stringify({ conversationId: child }),
      },
    ]);
    put(log(child), [{ type: 'USER_INPUT', content: 'child' }]);
    const source = host();
    const monitor = new Monitor(source as unknown as SessionManager, index, relay);
    const { entries } = await monitor.snapshot();
    expect(source.codexDesktopThreads).not.toHaveBeenCalled();
    expect(entries.find((e) => e.nativeId === child)?.parent).toBe('agy:parent');
    expect((await monitor.detail('agy:parent'))?.metrics?.tokens).toBe(34);
    expect(parseLocalHistory('agy', [{ type: 'SYSTEM_MESSAGE', content: 'skip' }])).toEqual([]);
  });
  it('keeps the managed activity, workflow nodes and recorded parent relationships addressable', async () => {
    const { index } = setup();
    const mock = {
      ...host(),
      workflowList: () => [
        { runId: 'run-1', workflow: 'review', state: 'running', cwd: '/repo', updatedAt: '2026-01-01' },
      ],
      workflowStatus: () => ({
        nodes: { check: { id: 'check', state: 'succeeded', kind: 'verifier', output: 'passed' } },
      }),
      getRunLedger: () => ({
        rows: [
          {
            session: 'reviewer',
            parent: 'run-1',
            engine: 'agy',
            tokensIn: 3,
            tokensOut: 4,
            ok: true,
            costUsd: 0,
            cwd: '/repo',
            ts: '2026-12-15',
          },
        ],
      }),
      monitorSessions: () => [
        { info: { name: 'live', engine: 'claude', cwd: '/repo', stats: {} }, busy: true, updated: 1700000000000 },
      ],
      monitorMessages: () => [{ kind: 'tool', text: 'Bearer secret' }],
    };
    const m = new Monitor(mock as unknown as SessionManager, index, relay);
    expect((await m.snapshot()).entries.find((e: Entry) => e.key === 'ledger:reviewer')?.parent).toBe('run:run-1');
    expect((await m.detail('run:run-1'))?.items[0].text).toBe('passed');
    expect((await m.detail('managed:live'))?.items[0].text).toBe('Bearer ***');
  });
});
it('authenticates the Chinese monitor, rejects invalid credentials, and preserves the classic dashboard', async () => {
  setup(['agy']);
  const token = 'monitor-test-auth-only';
  vi.stubEnv('OPENCLAW_SERVER_TOKEN', token);
  const port = await new Promise<number>((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const p = (server.address() as AddressInfo).port;
      server.close(() => resolve(p));
    });
  });
  const service = host();
  const reads = vi.spyOn(service, 'monitorSessions');
  const server = new EmbeddedServer(service as unknown as SessionManager, port);
  await server.start();
  const url = 'http://127.0.0.1:' + port;
  try {
    const anon = await fetch(url + '/dashboard', { headers: { Accept: 'text/html' } });
    expect(anon.status).toBe(401);
    const loginPage = await anon.text();
    expect(loginPage).toContain('服务令牌');
    expect(loginPage).not.toContain(token);
    expect((await fetch(url + '/monitor/overview')).status).toBe(401);
    expect((await fetch(url + '/login', { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status).toBe(
      401,
    );
    const login = await fetch(url + '/login', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
    expect(login.status).toBe(204);
    const cookie = login.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly');
    const request = (suffix: string) => fetch(url + suffix, { headers: { cookie: cookie.split(';')[0] } });
    expect(await (await request('/dashboard')).text()).toContain('多智能体监控中心');
    expect(await (await request('/dashboard?view=classic')).text()).toContain('Autoloop');
    expect((await request('/dashboard/monitor.js')).headers.get('content-type')).toContain('javascript');
    const views = await Promise.all([request('/monitor/overview'), request('/monitor/overview')]);
    expect(views.every((r) => r.ok && r.headers.get('cache-control') === 'no-store')).toBe(true);
    expect(reads).toHaveBeenCalledTimes(1);
    await request('/monitor/overview?wait=1');
    await request('/monitor/overview?refresh=1');
    expect(reads).toHaveBeenCalledTimes(3);
    expect((await request('/monitor/detail?id=unknown')).status).toBe(404);
  } finally {
    await server.stop();
  }
});

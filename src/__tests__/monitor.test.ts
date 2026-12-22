import { describe, it, vi, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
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
describe('monitor projections', () => {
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
  const server = new EmbeddedServer(host() as unknown as SessionManager, port);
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
    expect((await request('/monitor/detail?id=unknown')).status).toBe(404);
  } finally {
    await server.stop();
  }
});

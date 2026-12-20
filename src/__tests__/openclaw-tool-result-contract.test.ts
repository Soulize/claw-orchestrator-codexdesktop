import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import plugin, { toolsFor } from '../index.js';
import { SessionManager } from '../session-manager.js';

interface RegisteredTool {
  name: string;
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<unknown>;
}

interface AgentToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details: unknown;
}

function collectTools(): { tools: Map<string, RegisteredTool>; stop: () => void } {
  const tools = new Map<string, RegisteredTool>();
  let stop = () => {};
  const fakeApi = {
    pluginConfig: {},
    logger: { info: () => {}, error: () => {}, warn: () => {} },
    registerTool: (definition: RegisteredTool) => tools.set(definition.name, definition),
    on: () => {},
    registerHttpRoute: () => {},
    registerService: (service: { stop: () => void }) => {
      stop = service.stop;
    },
  };

  (plugin as unknown as { register: (api: unknown) => void }).register(fakeApi);
  return { tools, stop: () => stop() };
}

describe('Codex Desktop tool result contract', () => {
  it('routes all fourteen Desktop tools through the host manager and normalizes their result', async () => {
    const payload = { ok: true, desktop: { ownedBy: 'native-app' } };
    const manager = {
      codexDesktopStatus: vi.fn(async () => payload),
      codexDesktopProjects: vi.fn(async () => payload),
      codexDesktopThreads: vi.fn(async () => payload),
      codexDesktopModels: vi.fn(async () => payload),
      codexDesktopImport: vi.fn(async () => payload),
      codexDesktopRead: vi.fn(async () => payload),
      codexDesktopRename: vi.fn(async () => payload),
      codexDesktopOpen: vi.fn(async () => payload),
      codexDesktopSubmit: vi.fn(async () => payload),
      codexDesktopWait: vi.fn(async () => payload),
      codexDesktopRespond: vi.fn(async () => payload),
      codexDesktopAttachments: vi.fn(async () => payload),
      codexDesktopGoal: vi.fn(async () => payload),
      codexDesktopInspect: vi.fn(async () => payload),
    };
    const cases: Array<{
      tool: string;
      method: keyof typeof manager;
      params: Record<string, unknown>;
      expected: unknown[];
    }> = [
      { tool: 'status', method: 'codexDesktopStatus', params: {}, expected: [] },
      { tool: 'projects', method: 'codexDesktopProjects', params: {}, expected: [] },
      {
        tool: 'threads',
        method: 'codexDesktopThreads',
        params: { mode: 'all', source: 'desktop', hostId: 'host', archived: false, cursor: 'next', limit: 3 },
        expected: [{ mode: 'all', source: 'desktop', hostId: 'host', archived: false, cursor: 'next', limit: 3 }],
      },
      { tool: 'models', method: 'codexDesktopModels', params: {}, expected: [] },
      {
        tool: 'import',
        method: 'codexDesktopImport',
        params: { threadId: 'thread', name: 'session', cwd: 'workspace' },
        expected: [{ threadId: 'thread', name: 'session', cwd: 'workspace' }],
      },
      {
        tool: 'read',
        method: 'codexDesktopRead',
        params: {
          target: 'session',
          cursor: 'turn',
          itemCursor: 'item',
          turnLimit: 2,
          itemLimit: 4,
          includeOutputs: true,
        },
        expected: [
          { target: 'session', cursor: 'turn', itemCursor: 'item', turnLimit: 2, itemLimit: 4, includeOutputs: true },
        ],
      },
      {
        tool: 'rename',
        method: 'codexDesktopRename',
        params: { target: 'session', title: 'Title' },
        expected: ['session', 'Title'],
      },
      { tool: 'open', method: 'codexDesktopOpen', params: { target: 'session' }, expected: ['session'] },
      {
        tool: 'submit',
        method: 'codexDesktopSubmit',
        params: {
          name: 'session',
          message: 'task',
          requestId: 'request',
          model: 'gpt-test',
          effort: 'auto',
          plan: true,
          filePaths: ['note.txt'],
          imagePaths: ['screen.png'],
          timeout: 1000,
        },
        expected: [
          'session',
          'task',
          {
            requestId: 'request',
            model: 'gpt-test',
            effort: 'auto',
            plan: true,
            filePaths: ['note.txt'],
            imagePaths: ['screen.png'],
            timeout: 1000,
          },
        ],
      },
      {
        tool: 'wait',
        method: 'codexDesktopWait',
        params: { deliveryId: 'delivery', timeout: 1000 },
        expected: [{ deliveryId: 'delivery', timeout: 1000 }],
      },
      {
        tool: 'respond',
        method: 'codexDesktopRespond',
        params: { name: 'session', action: 'answer', text: 'answer', openInDesktop: true },
        expected: ['session', { action: 'answer', text: 'answer', openInDesktop: true }],
      },
      {
        tool: 'attachments',
        method: 'codexDesktopAttachments',
        params: { name: 'session', action: 'create', payload: { attachment_type: 'file', path: 'note.txt' } },
        expected: ['session', 'create', { attachment_type: 'file', path: 'note.txt' }],
      },
      {
        tool: 'goal',
        method: 'codexDesktopGoal',
        params: { name: 'session', action: 'set', objective: 'Goal', tokenBudget: 500, requireConfirmation: true },
        expected: ['session', { action: 'set', objective: 'Goal', tokenBudget: 500, requireConfirmation: true }],
      },
      {
        tool: 'inspect',
        method: 'codexDesktopInspect',
        params: { target: 'session', cwd: 'workspace' },
        expected: [{ target: 'session', cwd: 'workspace' }],
      },
    ];
    const tools = toolsFor(manager as unknown as SessionManager);

    expect(cases).toHaveLength(14);
    for (const entry of cases) {
      const result = (await tools
        .get(`codex_desktop_${entry.tool}`)!
        .execute('desktop-call', entry.params)) as AgentToolResult;
      expect(manager[entry.method], entry.tool).toHaveBeenCalledExactlyOnceWith(...entry.expected);
      expect(result.details, entry.tool).toBe(payload);
      expect(JSON.parse(result.content[0].text), entry.tool).toEqual(payload);
    }
  });

  it('preserves a Desktop manager refusal and never retries submission', async () => {
    const error = new Error('Desktop submission is unconfirmed; inspect the receipt before retrying');
    const submit = vi.fn(async () => {
      throw error;
    });
    const tools = toolsFor({ codexDesktopSubmit: submit } as unknown as SessionManager);

    await expect(
      tools.get('codex_desktop_submit')!.execute('desktop-refusal', {
        name: 'session',
        message: 'task',
        requestId: 'durable-request',
      }),
    ).rejects.toBe(error);
    expect(submit).toHaveBeenCalledExactlyOnceWith('session', 'task', { requestId: 'durable-request' });
  });

  it('forwards the Codex resume transport without spawning an independent manager', async () => {
    const resume = vi.fn(async () => ({ ok: true }));
    const tools = toolsFor({ codexResume: resume } as unknown as SessionManager);

    await tools.get('codex_resume')!.execute('desktop-resume', {
      session_id: 'thread',
      message: 'task',
      engine: 'codex-desktop',
    });
    expect(resume).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'thread',
      last: undefined,
      engine: 'codex-desktop',
      message: 'task',
      cwd: undefined,
      model: undefined,
      timeout: undefined,
    });
  });
});

describe('OpenClaw tool result contract', () => {
  const registration = collectTools();
  const codexModels = vi.spyOn(SessionManager.prototype, 'codexModels');

  beforeAll(() => {
    vi.stubEnv('CLAWO_NO_EMBEDDED_SERVER', '1');
  });

  afterAll(() => {
    registration.stop();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('wraps a plain handler payload in content and details', async () => {
    const payload = { ok: true as const, models: [{ id: 'gpt-test' }] };
    codexModels.mockResolvedValueOnce(payload);

    const result = (await registration.tools.get('codex_models')!.execute('call-1', {
      name: 'session-1',
    })) as AgentToolResult;

    expect(result).toEqual({
      content: [
        { type: 'text', text: '{\n  "ok": true,\n  "models": [\n    {\n      "id": "gpt-test"\n    }\n  ]\n}' },
      ],
      details: payload,
    });
    expect(result.details).toBe(payload);
  });

  it('serializes BigInt values in text while preserving the details payload', async () => {
    const payload = { ok: true as const, models: [{ contextWindow: 128_000n }] };
    codexModels.mockResolvedValueOnce(payload);

    const result = (await registration.tools.get('codex_models')!.execute('call-2', {
      name: 'session-1',
    })) as AgentToolResult;

    expect(result.content).toEqual([
      {
        type: 'text',
        text: '{\n  "ok": true,\n  "models": [\n    {\n      "contextWindow": "128000"\n    }\n  ]\n}',
      },
    ]);
    expect(result.details).toBe(payload);
  });

  it('preserves an existing AgentToolResult object by identity', async () => {
    const existing: AgentToolResult = {
      content: [{ type: 'text', text: 'already wrapped' }],
      details: { ok: true },
    };
    codexModels.mockResolvedValueOnce(existing as never);

    const result = await registration.tools.get('codex_models')!.execute('call-3', {
      name: 'session-1',
    });

    expect(result).toBe(existing);
  });

  it('propagates the original handler exception', async () => {
    const error = new Error('codex app-server unavailable');
    codexModels.mockRejectedValueOnce(error);

    const promise = registration.tools.get('codex_models')!.execute('call-4', {
      name: 'session-1',
    });

    await expect(promise).rejects.toBe(error);
  });

  it('routes the engine-capability tools to the manager, and passes its outcome through', async () => {
    const list = vi
      .spyOn(SessionManager.prototype, 'listSessionCommands')
      .mockResolvedValue([{ name: 'review', source: 'builtin', startsTurn: true }]);
    const run = vi
      .spyOn(SessionManager.prototype, 'runSessionCommand')
      .mockResolvedValue({ name: 'review', ok: false, text: '', startedTurn: true, error: 'no diff' });
    const quota = vi.spyOn(SessionManager.prototype, 'engineQuota').mockResolvedValue({ quotas: [], unavailable: [] });
    const aside = vi.spyOn(SessionManager.prototype, 'askAside').mockResolvedValue({ text: 'the config file' });
    const rewind = vi.spyOn(SessionManager.prototype, 'rewindSession').mockResolvedValue({ ok: true, turnsRemoved: 2 });
    const call = async (tool: string, params: Record<string, unknown>) =>
      ((await registration.tools.get(tool)!.execute('cap', params)) as AgentToolResult).details;

    expect(await call('session_command', { name: 's', action: 'list' })).toEqual({
      ok: true,
      commands: [{ name: 'review', source: 'builtin', startsTurn: true }],
    });
    expect(await call('session_command', { name: 's', action: 'run', command: '/review', args: 'HEAD' })).toMatchObject(
      {
        ok: false,
        error: 'no diff',
      },
    );
    expect(run).toHaveBeenCalledWith('s', '/review', 'HEAD', { timeout: undefined });
    await expect(
      registration.tools.get('session_command')!.execute('cap', { name: 's', action: 'run' }),
    ).rejects.toThrow(/needs a command/);
    expect(await call('engine_quota', { engine: 'agy' })).toEqual({ ok: true, quotas: [], unavailable: [] });
    expect(quota).toHaveBeenCalledWith('agy');
    expect(await call('session_aside', { name: 's', question: 'which file?' })).toEqual({
      ok: true,
      text: 'the config file',
    });
    expect(await call('session_rewind', { name: 's', turns: 2 })).toEqual({ ok: true, turnsRemoved: 2 });
    expect(rewind).toHaveBeenCalledWith('s', { turns: 2, messageId: undefined, files: undefined });
    for (const spy of [list, run, quota, aside, rewind]) spy.mockRestore();
  });

  it('registers only the namespaced Codex thread-listing tool', () => {
    expect(registration.tools).toHaveLength(103);
    expect(registration.tools.has('codex_thread_list')).toBe(true);
    expect(registration.tools.has('codex_threads')).toBe(false);
    expect(registration.tools.has('autoloop_resume')).toBe(true);
  });

  it('autoloop_resume normalizes {ok,state} by identity and propagates thrown manager errors', async () => {
    const state = {
      run_id: 'resume-contract',
      status: 'paused',
      iter: 1,
      subagents_spawned: true,
      started_at: '2026-10-29T00:00:00.000Z',
      workspace: '/tmp',
      ledger_dir: '/tmp/tasks/resume-contract',
      push_log_count: 0,
      status_reason: 'awaiting_resume',
      consecutive_phase_errors: 0,
      recent_phase_errors: [],
      metric_history: [],
      last_activity_at: 0,
    };
    const resume = vi.spyOn(SessionManager.prototype, 'autoloopResume').mockResolvedValue(state as never);
    try {
      const result = (await registration.tools.get('autoloop_resume')!.execute('resume-ok', {
        run_id: 'resume-contract',
      })) as AgentToolResult;
      const payload = { ok: true as const, state };
      expect(result.details).toEqual(payload);
      expect((result.details as { state: unknown }).state).toBe(state);
      expect(result.content[0]?.type).toBe('text');
      expect(result.content[0]?.text).toContain('"ok": true');

      const managerMessage = 'manager boom SECRET_SENTINEL_CONTRACT';
      resume.mockRejectedValueOnce(new Error(managerMessage));
      await expect(
        registration.tools.get('autoloop_resume')!.execute('resume-err', { run_id: 'resume-contract' }),
      ).rejects.toThrow(managerMessage);
      expect(resume).toHaveBeenCalledTimes(2);
    } finally {
      resume.mockRestore();
    }
  });
});

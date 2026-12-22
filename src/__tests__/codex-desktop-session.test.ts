/** Desktop session tests use only fake relay/state dependencies; no live IPC or native state. */
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  PersistentCodexDesktopSession,
  type DesktopSessionConfig,
  type DesktopSessionDependencies,
  type DesktopSessionTailer,
} from '../persistent-codex-desktop-session.js';
import type { DesktopDeliveryReceipt } from '../codex-desktop-state.js';
import type { JsonRecord } from '../codex-desktop-relay.js';
import { PLAN_INSTRUCTION } from '../capability-fallbacks.js';

class MemoryReceipts {
  rows = new Map<string, DesktopDeliveryReceipt>();
  writes: DesktopDeliveryReceipt[] = [];
  get(id: string): DesktopDeliveryReceipt | undefined {
    return structuredClone(this.rows.get(id));
  }
  list(): DesktopDeliveryReceipt[] {
    return structuredClone([...this.rows.values()]);
  }
  findRequest(id: string): DesktopDeliveryReceipt | undefined {
    return this.list().find((row) => row.requestId === id);
  }
  put(value: DesktopDeliveryReceipt): DesktopDeliveryReceipt {
    // Like the durable store, retain only delivery metadata, never raw outcomes.
    const safe: DesktopDeliveryReceipt = {
      deliveryId: value.deliveryId,
      requestId: value.requestId,
      threadId: value.threadId,
      turnId: value.turnId,
      clientThreadId: value.clientThreadId,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      deliveryStatus: value.deliveryStatus,
      state: value.state,
      promptHash: value.promptHash,
      nativeTool: value.nativeTool,
      sourceThreadId: value.sourceThreadId,
      preSendTurnIds: value.preSendTurnIds,
      previousTurnId: value.previousTurnId,
      rolloutPath: value.rolloutPath,
      rolloutOffset: value.rolloutOffset,
      afterCursor: value.afterCursor,
      model: value.model,
      deliveryMode: value.deliveryMode,
      sessionName: value.sessionName,
    };
    this.rows.set(value.deliveryId, structuredClone(safe));
    this.writes.push(structuredClone(safe));
    return safe;
  }
}
class FakeTailer extends EventEmitter implements DesktopSessionTailer {
  start = vi.fn();
  stop = vi.fn();
  poll = vi.fn();
  state: JsonRecord = { rolloutOffset: 100, totals: { input: 0, cached: 0, output: 0 }, subAgents: [] };
  snapshot(): JsonRecord {
    return structuredClone(this.state);
  }
  event(type: string, turnId: string, payload: JsonRecord = {}, historical = false): void {
    this.state.rolloutOffset = Number(this.state.rolloutOffset) + 100;
    this.emit('event', { type, time: new Date().toISOString(), turnId, payload, historical });
  }
}
function turn(id: string, status: string, output = '', prompt?: string): JsonRecord {
  return {
    id,
    status,
    output,
    ...(prompt ? { items: [{ type: 'userMessage', content: [{ type: 'inputText', text: prompt }] }] } : {}),
  };
}
function delegation(prompt: string, name = 'create_thread', source = 'executor-only') {
  const encoded = prompt.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return {
    type: 'functionCallOutput',
    namespace: 'codex_app',
    name,
    output: {
      text:
        '<codex_delegation>\n  <source_thread_id>' +
        source +
        '</source_thread_id>\n  <input>' +
        encoded +
        '</input>\n</codex_delegation>',
      truncated: false,
    },
  };
}
function fixture(config: Partial<DesktopSessionConfig> = {}, receipts = new MemoryReceipts()) {
  const tailer = new FakeTailer();
  const callTool = vi.fn();
  const relay = {
    connect: vi.fn(async () => undefined),
    listTools: vi.fn(async () => [
      { name: 'create_thread', inputSchema: { properties: { model: { enum: ['gpt-5.5'] } } } },
    ]),
    status: vi.fn(() => ({ connected: true, executorThreadId: 'executor-only' })),
    callTool: async <T = JsonRecord>(...args: unknown[]): Promise<T> => {
      callTool(...args);
      return {} as T;
    },
    listProjects: vi.fn(async () => ({
      projects: [{ projectId: 'project-1', projectKind: 'local', path: process.cwd(), hostId: 'local' }],
    })),
    listThreads: vi.fn(async (): Promise<JsonRecord> => ({ threads: [] })),
    readThread: vi.fn(
      async (): Promise<JsonRecord> => ({
        schemaVersion: 1,
        thread: { id: 'thread-1', kind: 'codex', hostId: 'local', status: { type: 'idle' }, cwd: process.cwd() },
        page: { nextCursor: 'after' },
        turns: [turn('native-turn', 'completed', 'fresh answer')],
      }),
    ),
    createThread: vi.fn(async (): Promise<JsonRecord> => ({ threadId: 'thread-1', turnId: 'native-turn' })),
    sendMessageToThread: vi.fn(async (): Promise<JsonRecord> => ({ threadId: 'thread-1', turnId: 'native-turn' })),
    forkThread: vi.fn(async (): Promise<JsonRecord> => ({ thread: { id: 'fork-1', cwd: process.cwd(), turns: [] } })),
    waitThreads: vi.fn(async (): Promise<JsonRecord> => ({})),
    setThreadTitle: vi.fn(async (): Promise<JsonRecord> => ({})),
    navigateToThread: vi.fn(async (): Promise<JsonRecord> => ({})),
    openInCodex: vi.fn(async (): Promise<JsonRecord> => ({})),
    listAttachments: vi.fn(async (): Promise<JsonRecord> => ({ attachments: [] })),
    createAttachment: vi.fn(async (): Promise<JsonRecord> => ({})),
    removeAttachment: vi.fn(async (): Promise<JsonRecord> => ({})),
    readThreadTerminal: vi.fn(async (): Promise<JsonRecord> => ({ output: 'terminal' })),
  };
  const metadata = {
    models: vi.fn(() => [{ id: 'gpt-5.5' }]),
    skills: vi.fn(() => [{ name: 'sample-skill' }]),
    plugins: vi.fn(() => []),
    mcp: vi.fn(() => [{ name: 'configured', runtimeStatus: 'unknown' }]),
    nativeGoal: vi.fn(() => undefined),
  };
  const dependencies: DesktopSessionDependencies = { relay, receipts, metadata, createTailer: () => tailer };
  const session = new PersistentCodexDesktopSession(
    { name: 'desktop', cwd: process.cwd(), permissionMode: 'acceptEdits', ...config },
    dependencies,
  );
  return { session, relay, receipts, tailer, metadata, dependencies, callTool };
}
async function imported(config: Partial<DesktopSessionConfig> = {}) {
  const f = fixture({ resumeSessionId: 'thread-1', ...config });
  f.relay.readThread.mockResolvedValue({
    schemaVersion: 1,
    thread: { id: 'thread-1', kind: 'codex', hostId: 'local', status: { type: 'idle' }, cwd: process.cwd() },
    turns: [turn('old', 'completed', 'stale answer')],
    page: { nextCursor: 'before' },
  });
  await f.session.start();
  return f;
}

describe('PersistentCodexDesktopSession', () => {
  it('advertises only real Desktop capabilities and starts lazily without a model turn', async () => {
    const { session, relay } = fixture();
    expect(session.commandStyle).toBe('rpc');
    expect(session.perSendModel).toBe(true);
    expect(session.forksConversation).toBe(true);
    expect(session.mcpTransports).toEqual([]);
    expect(session.asideUnavailable).toContain('read-only');
    expect('deliverMidTurn' in session).toBe(false);
    expect('nativeGoalSession' in session).toBe(false);
    expect('rewind' in session).toBe(false);
    expect('readOnlyMode' in session).toBe(false);
    await session.start();
    expect(session.isReady).toBe(true);
    expect(session.codexThreadId).toBeUndefined();
    expect(relay.createThread).not.toHaveBeenCalled();
    expect(relay.sendMessageToThread).not.toHaveBeenCalled();
    session.stop();
  });

  it.each([
    { permissionMode: 'plan' as const },
    { permissionMode: 'bypassPermissions' as const },
    { dangerouslySkipPermissions: true },
    { sandboxMode: 'danger-full-access' as const },
    { sandboxMode: 'read-only' as const },
    { sandboxMode: 'workspace-write' as const },
    { restricted: true },
    { allowedTools: ['Read'] },
    { disallowedTools: ['Bash'] },
    { tools: [] },
    { mcpServers: {} },
    { strictMcpConfig: true },
    { codexConfig: { approval_policy: 'never' } },
    { systemPrompt: 'enforce this' },
    { noSessionPersistence: true },
  ])('fails closed before native connection for policy %j', async (config) => {
    const { session, relay } = fixture(config);
    await expect(session.start()).rejects.toThrow('cannot enforce');
    expect(relay.connect).not.toHaveBeenCalled();
  });

  it('requires exact project cwd or an explicit projectless choice', async () => {
    const bad = fixture({ cwd: '/different-directory' });
    await expect(bad.session.start()).rejects.toThrow('matching cwd');
    expect(bad.relay.createThread).not.toHaveBeenCalled();
    const explicit = fixture({ desktopProjectless: true, desktopDirectoryName: 'scratch' });
    await explicit.session.start();
    await explicit.session.submitAsync('hello');
    expect(explicit.relay.createThread).toHaveBeenCalledWith({
      prompt: 'hello',
      target: { type: 'projectless', directoryName: 'scratch' },
    });
    explicit.session.stop();
  });

  it('imports natively without sending and forks only through the Desktop relay', async () => {
    const f = await imported({ forkSession: true });
    expect(f.relay.readThread).toHaveBeenCalledWith({ threadId: 'thread-1', includeTurns: true });
    expect(f.relay.forkThread).toHaveBeenCalledWith({ threadId: 'thread-1' });
    expect(f.session.codexThreadId).toBe('fork-1');
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    expect(f.relay.createThread).not.toHaveBeenCalled();
    f.session.stop();
  });

  it('creates with native target/prompt/thinking then returns the exact correlated turn', async () => {
    const f = fixture({ model: 'gpt-5.5', effort: 'high', desktopThreadTitle: 'managed' });
    const bound = vi.fn();
    f.session.on('thread-bound', bound);
    await f.session.start();
    const result = await f.session.send('hello');
    expect(f.relay.createThread).toHaveBeenCalledWith({
      prompt: 'hello',
      model: 'gpt-5.5',
      thinking: 'high',
      title: 'managed',
      target: { type: 'project', projectId: 'project-1', environment: { type: 'local' } },
    });
    expect(result).toMatchObject({ text: 'fresh answer', event: { turnId: 'native-turn', is_error: false } });
    expect(bound).toHaveBeenCalledWith({ threadId: 'thread-1', cwd: process.cwd() });
    expect(f.session.getStats()).toMatchObject({ turns: 1, turnsSucceeded: 1 });
    expect(f.receipts.list()[0]).toMatchObject({
      deliveryStatus: 'accepted',
      state: 'completed',
      turnId: 'native-turn',
    });
    f.session.stop();
  });

  it('correlates the delegated first turn, including escaped text, with no synthetic user message or resubmission', async () => {
    const f = fixture({ permissionMode: 'default' });
    await f.session.start();
    const prompt = '第一行 <tag> &amp;\n第二行  ';
    f.relay.createThread.mockResolvedValue({ threadId: 'thread-1' });
    const sent = await f.session.submitAsync(prompt);
    expect(sent.turnId).toBeUndefined();
    f.relay.readThread.mockResolvedValue({
      thread: { id: 'thread-1' },
      turns: [
        {
          id: 'first',
          status: 'completed',
          items: [delegation(prompt), { type: 'agentMessage', text: 'completed once' }],
        },
      ],
    });
    const result = await f.session.waitForReply(sent.deliveryId, { timeout: 200 });
    expect(f.relay.readThread).toHaveBeenCalledWith(
      expect.objectContaining({ includeOutputs: true, threadId: 'thread-1' }),
    );
    expect(result).toMatchObject({ text: 'completed once', event: { turnId: 'first', subtype: 'success' } });
    expect(f.receipts.get(sent.deliveryId)).toMatchObject({ state: 'completed', turnId: 'first' });
    expect(f.relay.createThread).toHaveBeenCalledTimes(1);
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    expect(JSON.stringify(f.receipts.list())).not.toContain('第一行');
    expect(f.session.desktopState.permissionSource).toBe('desktop-default');
    f.session.stop();
  });

  it('recovers pre-upgrade creation receipts from the exact delegated turn after restart', async () => {
    const receipts = new MemoryReceipts();
    receipts.put({
      deliveryId: 'old-id',
      threadId: 'thread-1',
      createdAt: new Date().toISOString(),
      state: 'submitted',
      deliveryStatus: 'accepted',
      rolloutOffset: 0,
      preSendTurnIds: [],
      promptHash: createHash('sha256').update('old task').digest('hex'),
    });
    const f = fixture({ resumeSessionId: 'thread-1' }, receipts);
    f.relay.readThread.mockResolvedValue({
      threadId: 'thread-1',
      turns: [
        { ...turn('original', 'completed', 'correct'), items: [delegation('old task')] },
        turn('later', 'completed', 'unrelated', 'external'),
      ],
    });
    await f.session.start();
    expect(await f.session.waitForReply('old-id', { timeout: 200 })).toMatchObject({
      text: 'correct',
      event: { turnId: 'original' },
    });
    expect(f.relay.createThread).not.toHaveBeenCalled();
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    f.session.stop();
  });

  it('excludes unrelated outputs, incomplete echoes, other senders and duplicate delegated matches', async () => {
    const f = fixture();
    f.relay.createThread.mockResolvedValue({ threadId: 'thread-1' });
    await f.session.start();
    const sent = await f.session.submitAsync('same');
    const entry = delegation('same');
    const bad = [
      { ...entry, namespace: 'another' },
      { ...entry, name: 'search' },
      { ...entry, type: 'agentMessage' },
      { ...entry, output: { ...entry.output, truncated: true } },
      delegation('same', 'send_message_to_thread'),
      delegation('same', 'create_thread', 'different'),
      delegation('wrong'),
      { ...entry, output: { text: entry.output.text + ' trailing' } },
    ];
    const turns = bad.map((item, i) => ({ ...turn('other-' + i, 'completed', 'wrong'), items: [item] }));
    f.relay.readThread.mockResolvedValue({ threadId: 'thread-1', turns });
    expect((await f.session.waitForReply(sent.deliveryId, { timeout: 10 })).event.subtype).toBe(
      'observation-unavailable',
    );
    f.relay.readThread.mockResolvedValue({
      threadId: 'thread-1',
      turns: ['a', 'b'].map((id) => ({ ...turn(id, 'completed'), items: [entry] })),
    });
    expect((await f.session.waitForReply(sent.deliveryId, { timeout: 10 })).event.subtype).toBe(
      'observation-unavailable',
    );
    expect(f.receipts.get(sent.deliveryId)?.turnId).toBeUndefined();
    f.session.stop();
  });

  it('matches a live delegated follow-up only beyond the existing turn and byte watermarks', async () => {
    const f = await imported();
    f.relay.sendMessageToThread.mockResolvedValue({ threadId: 'thread-1' });
    const sent = await f.session.submitAsync('follow up');
    const echo = delegation('follow up', 'send_message_to_thread');
    const raw = { ...echo, type: 'function_call_output', output: echo.output.text };
    f.tailer.event('tool_result', 'old', raw);
    expect(sent.turnId).toBeUndefined();
    f.tailer.event('tool_result', 'new', raw);
    f.tailer.event('task_complete', 'new', { last_agent_message: 'done' });
    expect((await f.session.waitForReply(sent.deliveryId, { timeout: 200 })).text).toBe('done');
    expect(f.receipts.get(sent.deliveryId)?.turnId).toBe('new');
    f.session.stop();
  });

  it('does not accept an old latest response after mutation returns no turn id', async () => {
    const f = await imported();
    f.relay.sendMessageToThread.mockResolvedValue({ threadId: 'thread-1' });
    const receipt = await f.session.submitAsync('new question');
    const result = await f.session.waitForReply(receipt.deliveryId, { timeout: 5 });
    expect(result.text).toBe('');
    expect(result.event).toMatchObject({ subtype: 'observation-unavailable', nativeTaskCancelled: false });
    expect(receipt.preSendTurnIds).toEqual(['old']);
    expect(receipt.rolloutOffset).toBe(100);
    expect(f.session.getStats().turnsSucceeded).toBe(0);
    f.session.stop();
  });

  it('correlates only a unique new turn whose native user echo hashes to the sent prompt', async () => {
    const f = await imported();
    f.relay.sendMessageToThread.mockResolvedValue({ threadId: 'thread-1' });
    const receipt = await f.session.submitAsync('unique prompt', { requestId: 'echo-id' });
    f.relay.readThread.mockResolvedValue({
      schemaVersion: 1,
      thread: { id: 'thread-1', kind: 'codex', hostId: 'local', status: { type: 'idle' } },
      turns: [
        turn('old', 'completed', 'stale'),
        turn('unrelated', 'completed', 'wrong', 'other prompt'),
        turn('ours', 'completed', 'correct', 'unique prompt'),
      ],
    });
    const unsolicited = vi.fn();
    f.session.on('unsolicited_result', unsolicited);
    const result = await f.session.waitForReply(receipt.deliveryId, { timeout: 100 });
    expect(result).toMatchObject({ text: 'correct', event: { turnId: 'ours' } });
    expect(unsolicited).toHaveBeenCalledTimes(1);
    expect(f.session.getStats()).toMatchObject({ turns: 2, turnsSucceeded: 1 });
    expect(f.receipts.get(receipt.deliveryId)?.turnId).toBe('ours');
    f.session.stop();
  });

  it('rejects ambiguous duplicate user echoes rather than picking a latest turn', async () => {
    const f = await imported();
    f.relay.sendMessageToThread.mockResolvedValue({ threadId: 'thread-1' });
    const receipt = await f.session.submitAsync('same');
    f.relay.readThread.mockResolvedValue({
      thread: { id: 'thread-1', turns: [turn('a', 'completed', 'a', 'same'), turn('b', 'completed', 'b', 'same')] },
    });
    expect((await f.session.waitForReply(receipt.deliveryId, { timeout: 5 })).event.subtype).toBe(
      'observation-unavailable',
    );
    expect(f.receipts.get(receipt.deliveryId)?.turnId).toBeUndefined();
    f.session.stop();
  });

  it('durably marks dispatch before mutation, preserves ambiguity, and deduplicates requestId without resend', async () => {
    const f = await imported();
    f.relay.sendMessageToThread.mockImplementation(async () => {
      expect(f.receipts.list()[0]).toMatchObject({ state: 'dispatched', previousTurnId: 'old', rolloutOffset: 100 });
      throw new Error('pipe closed after write');
    });
    const receipt = await f.session.submitAsync('do work', { requestId: 'dedup' });
    expect(receipt.status).toBe('unconfirmed');
    expect(receipt.error).toContain('Do not resend');
    const again = await f.session.submitAsync('do work', { requestId: 'dedup' });
    expect(again.deliveryId).toBe(receipt.deliveryId);
    expect(f.relay.sendMessageToThread).toHaveBeenCalledTimes(1);
    await expect(f.session.submitAsync('different', { requestId: 'dedup' })).rejects.toThrow('different');
    f.session.stop();
  });

  it('preserves pending creation and never replays it for the same requestId', async () => {
    const f = fixture();
    f.relay.createThread.mockResolvedValue({ clientThreadId: 'pending-client-id' });
    await f.session.start();
    const receipt = await f.session.submitAsync('create once', { requestId: 'pending-create' });
    expect(receipt).toMatchObject({ deliveryStatus: 'pending_creation', clientThreadId: 'pending-client-id' });
    await f.session.submitAsync('create once', { requestId: 'pending-create' });
    expect(f.relay.createThread).toHaveBeenCalledTimes(1);
    expect((await f.session.waitForReply(receipt.deliveryId)).event.subtype).toBe('pending-creation');
    f.session.stop();
  });

  it('times out only its observer and allows the same receipt to be awaited later', async () => {
    const f = await imported();
    const receipt = await f.session.submitAsync('slow');
    f.relay.readThread.mockResolvedValue({ thread: { id: 'thread-1', turns: [turn('native-turn', 'inProgress')] } });
    const first = await f.session.waitForReply(receipt.deliveryId, { timeout: 5 });
    expect(first.event).toMatchObject({ subtype: 'observer-timeout', nativeTaskCancelled: false });
    expect(f.relay.waitThreads).toHaveBeenCalledWith(
      [{ threadId: 'thread-1', afterCursor: 'before' }],
      expect.any(Number),
      expect.any(AbortSignal),
    );
    f.relay.readThread.mockResolvedValue({
      thread: { id: 'thread-1', turns: [turn('native-turn', 'completed', 'later')] },
    });
    expect((await f.session.waitForReply(receipt.deliveryId, { timeout: 100 })).text).toBe('later');
    expect(f.relay.sendMessageToThread).toHaveBeenCalledTimes(1);
    expect(await f.session.interrupt()).toMatchObject({ interrupted: false, requiresDesktopUi: true });
    f.session.stop();
  });

  it('bounds a hung native observer and stops only the observer on stop()', async () => {
    const f = await imported();
    const receipt = await f.session.submitAsync('slow');
    f.relay.readThread.mockImplementation(() => new Promise<JsonRecord>(() => undefined));
    const waiting = f.session.waitForReply(receipt.deliveryId, { timeout: 10_000 });
    f.session.stop();
    expect((await waiting).event).toMatchObject({ subtype: 'observer-stopped', nativeTaskCancelled: false });
    expect(f.tailer.stop).toHaveBeenCalled();
  });

  it('requires Desktop UI for native approvals and never turns prompt text into approval', async () => {
    const f = await imported();
    const receipt = await f.session.submitAsync('needs approval');
    f.relay.readThread.mockResolvedValue({
      schemaVersion: 1,
      thread: { id: 'thread-1', status: { type: 'waitingOnApproval' } },
      turns: [turn('native-turn', 'inProgress')],
    });
    expect((await f.session.waitForReply(receipt.deliveryId, { timeout: 100 })).event).toMatchObject({
      requiresDesktopUi: true,
      subtype: 'requires-desktop-ui',
    });
    expect(await f.session.respondInteraction({ interactionId: 'approval', response: 'yes' })).toMatchObject({
      responded: false,
      requiresDesktopUi: true,
    });
    expect(f.relay.sendMessageToThread).toHaveBeenCalledTimes(1);
    f.session.stop();
  });

  it('reports follow-ups honestly instead of advertising mid-turn steer', async () => {
    const f = await imported();
    const outcome = await f.session.steer('next instruction');
    expect(outcome).toMatchObject({ steered: false, queuedAsFollowUp: true, deliveryMode: 'follow-up-message' });
    expect(f.relay.sendMessageToThread).toHaveBeenCalledWith({ threadId: 'thread-1', prompt: 'next instruction' });
    f.session.stop();
  });

  it('keeps the pricing fallback separate from a native thread model and per-send overrides', async () => {
    const f = await imported();
    expect(f.session.getCost().model).toBe('default');
    f.tailer.state.model = 'gpt-6.2-sol';
    expect(f.session.getCost().model).toBe('gpt-6.2-sol');
    f.relay.readThread.mockResolvedValue({
      thread: { id: 'thread-1', model: 'gpt-6.3-astra' },
      turns: [turn('old', 'completed')],
    });
    await f.session.readThread();
    expect(f.session.getCost().model).toBe('gpt-6.3-astra');
    const sent = await f.session.submitAsync('selected', { model: 'gpt-6.1-sol', effort: 'xhigh' });
    expect(f.relay.sendMessageToThread).toHaveBeenCalledWith({
      threadId: 'thread-1',
      prompt: 'selected',
      model: 'gpt-6.1-sol',
      thinking: 'xhigh',
    });
    f.relay.readThread.mockResolvedValue({
      thread: { id: 'thread-1', model: 'gpt-6.1-sol' },
      turns: [turn('native-turn', 'completed', 'done')],
    });
    expect((await f.session.waitForReply(sent.deliveryId, { timeout: 200 })).event.model).toBe('gpt-6.1-sol');
    expect(f.session.getCost().model).toBe('gpt-6.1-sol');
    f.session.stop();
  });

  it('changes model/effort for the next send without changing the running native task', async () => {
    const f = await imported();
    await f.session.setModelLive('gpt-next');
    await f.session.setEffortLive('high');
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    await f.session.submitAsync('override', { model: 'gpt-once', effort: 'low', plan: true });
    expect(f.relay.sendMessageToThread).toHaveBeenLastCalledWith({
      threadId: 'thread-1',
      prompt: `${PLAN_INSTRUCTION}\n\noverride`,
      model: 'gpt-once',
      thinking: 'low',
    });
    await f.session.submitAsync('default');
    expect(f.relay.sendMessageToThread).toHaveBeenLastCalledWith({
      threadId: 'thread-1',
      prompt: 'default',
      model: 'gpt-next',
      thinking: 'high',
    });
    f.session.stop();
  });

  it('keeps native goals read-only and shares the existing Claw turn-goal controller', async () => {
    const f = await imported();
    f.tailer.state.goal = { id: 'native-goal', objective: 'native objective', status: 'paused' };
    expect(f.session.nativeGoal).toMatchObject({ ownership: 'native', controllable: false });
    expect(f.session.clawGoalSession).toBe(f.session.clawGoalSession);
    expect(await f.session.setGoal('claw objective')).toMatchObject({ confirmed: false, ownership: 'claw-managed' });
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    expect((await f.session.getGoal()).nativeGoal).toMatchObject({ id: 'native-goal' });
    await f.session.clearGoal();
    expect(f.session.nativeGoal?.id).toBe('native-goal');
    f.session.stop();
  });

  it('streams only owned tailer callbacks and never completes a task for a tool_result', async () => {
    const f = await imported();
    const receipt = await f.session.submitAsync('stream');
    f.relay.readThread.mockResolvedValue({ thread: { id: 'thread-1', turns: [turn('native-turn', 'inProgress')] } });
    const callbacks = { onText: vi.fn(), onToolUse: vi.fn(), onToolResult: vi.fn() };
    const waiting = f.session.waitForReply(receipt.deliveryId, { timeout: 1000, callbacks });
    await vi.waitFor(() => expect(f.relay.waitThreads).toHaveBeenCalled());
    f.tailer.event('agent_message', 'external', { message: 'not ours' });
    f.tailer.event('agent_message', 'native-turn', { message: 'streamed answer' });
    f.tailer.event('tool_call', 'native-turn', { name: 'read' });
    f.tailer.event('tool_result', 'native-turn', { text: 'tool output' });
    expect(callbacks.onText).toHaveBeenCalledWith('streamed answer');
    expect(callbacks.onText).not.toHaveBeenCalledWith('not ours');
    expect(callbacks.onToolUse).toHaveBeenCalledTimes(1);
    expect(callbacks.onToolResult).toHaveBeenCalledTimes(1);
    expect(f.session.getStats().turnsSucceeded).toBe(0);
    f.tailer.event('task_complete', 'native-turn', {});
    expect((await waiting).text).toBe('streamed answer');
    expect(f.session.getStats()).toMatchObject({ turns: 1, turnsSucceeded: 1, toolCalls: 1 });
    f.session.stop();
  });

  it('records external Desktop completion once, without resolving or double-counting an owned turn', async () => {
    const f = await imported();
    const unsolicited = vi.fn();
    f.session.on('unsolicited_result', unsolicited);
    f.tailer.event('task_complete', 'outside', { text: 'outside result', usage: { inputTokens: 10, outputTokens: 4 } });
    await vi.waitFor(() => expect(unsolicited).toHaveBeenCalledTimes(1));
    f.tailer.event('task_complete', 'outside', { text: 'outside result' });
    expect(unsolicited).toHaveBeenCalledTimes(1);
    expect(f.session.getStats()).toMatchObject({ turns: 1, turnsSucceeded: 0, tokensIn: 10, tokensOut: 4 });
    expect(f.session.getHistory()).toHaveLength(1);
    f.session.stop();
  });

  it('exposes info commands from safe metadata without invented native listing calls', async () => {
    const f = await imported();
    for (const command of [
      'status',
      'models',
      'skills',
      'plugins',
      'mcp',
      'thread',
      'items',
      'rollout',
      'terminal',
      'attachments',
      'subagents',
      'projects',
      'open',
    ]) {
      expect(await f.session.runCommand(command)).toMatchObject({ ok: true, startedTurn: false });
    }
    expect(f.callTool).not.toHaveBeenCalled();
    expect(f.relay.createThread).not.toHaveBeenCalled();
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    expect(f.metadata.models).toHaveBeenCalled();
    expect(f.relay.navigateToThread).toHaveBeenCalledWith('thread-1');
    f.session.stop();
  });

  it('refuses images, requires opt-in for prompt references, and protects attachment thread scope', async () => {
    const f = await imported();
    await expect(f.session.submitAsync('image', { images: ['photo.png'] })).rejects.toThrow('native image');
    await expect(f.session.submitAsync('ref', { fileReferences: ['code.ts'] })).rejects.toThrow('allowFileReferences');
    await f.session.submitAsync('ref', { fileReferences: ['code.ts'], allowFileReferences: true });
    expect(f.relay.sendMessageToThread).toHaveBeenCalledWith({
      threadId: 'thread-1',
      prompt: 'ref\n\nFile references (prompt text only):\n- code.ts',
    });
    await expect(f.session.attachments('create', { contextThreadId: 'unrelated' })).rejects.toThrow(
      'managed Desktop thread',
    );
    await f.session.attachments('create', { text: 'note' });
    expect(f.relay.createAttachment).toHaveBeenCalledWith('thread-1', { text: 'note' });
    expect(f.session.resolveModel('gpt-5.5')).toBe('gpt-5.5');
    f.session.stop();
  });

  it('rejects remote, ambiguous, and explicit mismatched projects before thread mutations', async () => {
    const remote = fixture();
    remote.relay.listProjects.mockResolvedValue({
      projects: [{ projectId: 'remote', projectKind: 'remote', path: process.cwd(), hostId: 'remote-host' }],
    });
    await expect(remote.session.start()).rejects.toThrow('saved local project');
    const ambiguous = fixture();
    ambiguous.relay.listProjects.mockResolvedValue({
      projects: [
        { projectId: 'a', projectKind: 'local', path: process.cwd(), hostId: 'local' },
        { projectId: 'b', projectKind: 'local', path: process.cwd(), hostId: 'local' },
      ],
    });
    await expect(ambiguous.session.start()).rejects.toThrow('saved local project');
    const mismatch = fixture({
      desktopProjectId: 'project-1',
      cwd: '/missing-project-directory',
      resumeSessionId: 'thread-1',
    });
    await expect(mismatch.session.start()).rejects.toThrow('matching cwd');
    expect(remote.relay.createThread).not.toHaveBeenCalled();
    expect(ambiguous.relay.createThread).not.toHaveBeenCalled();
    expect(mismatch.relay.forkThread).not.toHaveBeenCalled();
  });

  it('exposes native external activity and idle state without claiming observer ownership', async () => {
    const f = await imported();
    f.relay.readThread.mockResolvedValue({
      schemaVersion: 1,
      thread: { id: 'thread-1', status: { type: 'active' }, contextPercent: 37 },
      turns: [],
    });
    await f.session.inspect();
    expect(f.session.isBusy).toBe(true);
    expect(f.session.getStats().contextPercent).toBe(37);
    f.relay.readThread.mockResolvedValue({
      schemaVersion: 1,
      thread: { id: 'thread-1', status: { type: 'idle' } },
      turns: [],
    });
    await f.session.inspect();
    expect(f.session.isBusy).toBe(false);
    f.session.stop();
  });

  it('confirms a staged goal through the supplied held starter and retains it on a rejected gate', async () => {
    const f = await imported();
    await f.session.setGoal('objective');
    const starter = vi.fn(async () => ({
      objective: 'objective',
      status: 'active' as const,
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
    }));
    await f.session.confirmGoal(starter);
    expect(starter).toHaveBeenCalledWith({ objective: 'objective' });
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    await f.session.setGoal('second');
    await expect(
      f.session.confirmGoal(async () => {
        throw new Error('gate rejected');
      }),
    ).rejects.toThrow('gate rejected');
    expect((await f.session.getGoal()).proposal).toEqual({ objective: 'second' });
    await f.session.respondInteraction({ response: { action: 'reject' } });
    expect((await f.session.getGoal()).proposal).toBeUndefined();
    f.session.stop();
  });

  it('resumes a durable receipt by exact turn id without replaying its mutation', async () => {
    const store = new MemoryReceipts();
    store.put({
      deliveryId: 'durable',
      requestId: 'durable-request',
      threadId: 'thread-1',
      turnId: 'native-turn',
      createdAt: new Date().toISOString(),
      deliveryStatus: 'accepted',
      state: 'submitted',
      promptHash: createHash('sha256').update('original').digest('hex'),
      preSendTurnIds: ['old'],
    });
    const f = fixture({ resumeSessionId: 'thread-1' }, store);
    await f.session.start();
    const result = await f.session.waitForReply('durable', { timeout: 100 });
    expect(result.text).toBe('fresh answer');
    expect(f.relay.createThread).not.toHaveBeenCalled();
    expect(f.relay.sendMessageToThread).not.toHaveBeenCalled();
    f.session.stop();
  });
});

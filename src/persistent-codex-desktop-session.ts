/**
 * A managed view of a thread owned by the running Codex Desktop application.
 *
 * This wrapper never starts an app-server or owns the native task. A send is a
 * durable delivery receipt plus a bounded observer, not a process lifetime.
 */
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  getCodexDesktopRelay,
  type CodexDesktopRelay,
  type DesktopProject,
  type JsonRecord,
} from './codex-desktop-relay.js';
import {
  CodexDesktopRolloutTailer,
  DesktopReceiptStore,
  delegationEcho,
  loadDesktopModelCatalog,
  listDesktopSkills,
  listDesktopPlugins,
  listDesktopMcpConfig,
  matchDesktopProject,
  readNativeThreadGoal,
  type DesktopDeliveryReceipt as StoredReceipt,
  type DesktopDelegation,
  type DesktopTurnEvidence,
} from './codex-desktop-state.js';
import { CODEX_INIT_PROMPT } from './codex-commands.js';
import { withPlanInstruction } from './capability-fallbacks.js';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_ITEMS, SESSION_EVENT, TURN_TIMEOUT_MS } from './constants.js';
import { getContextWindow, getModelPricing, resolveAlias } from './models.js';
import { TurnGoalSession } from './turn-goal-session.js';
import type { GoalSnapshot } from './kernel/nodes/goal.js';
import type {
  CommandOutcome,
  ContextBreakdown,
  CostBreakdown,
  EffortLevel,
  EngineCommand,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  StreamCallbacks,
  StreamEvent,
  TurnResult,
} from './types.js';

export type DesktopSessionConfig = SessionConfig & {
  desktopProjectId?: string;
  desktopThreadTitle?: string;
  desktopOpenInApp?: boolean;
  desktopProjectless?: boolean;
  desktopDirectoryName?: string;
};

export interface DesktopSubmitOptions extends SessionSendOptions {
  requestId?: string;
  /** These are ordinary prompt references, NOT native image attachments. */
  fileReferences?: string[];
  allowFileReferences?: boolean;
  deliveryMode?: 'follow-up-message';
}
export interface DesktopWaitOptions {
  timeout?: number;
  callbacks?: StreamCallbacks;
  signal?: AbortSignal;
}
export interface DesktopRespondOptions {
  interactionId?: string;
  response?: unknown;
}
export type DesktopGoalOperation = { objective: string; tokenBudget?: number | null; context?: string };

export interface DesktopDeliveryReceipt extends StoredReceipt {
  status: 'prepared' | 'dispatched' | 'submitted' | 'running' | 'completed' | 'failed' | 'unconfirmed';
  createdAt: string;
  updatedAt: string;
  promptHash: string;
  preSendTurnIds: string[];
  model?: string;
  deliveryMode?: 'follow-up-message';
  outcome?: TurnResult;
  error?: string;
  [key: string]: unknown;
}

/** All dependencies are replaceable with fakes; tests never inspect live IPC/state. */
export interface DesktopSessionDependencies {
  relay?: Pick<
    CodexDesktopRelay,
    | 'connect'
    | 'listTools'
    | 'status'
    | 'callTool'
    | 'listProjects'
    | 'listThreads'
    | 'readThread'
    | 'createThread'
    | 'sendMessageToThread'
    | 'forkThread'
    | 'waitThreads'
    | 'setThreadTitle'
    | 'navigateToThread'
    | 'openInCodex'
    | 'listAttachments'
    | 'createAttachment'
    | 'removeAttachment'
    | 'readThreadTerminal'
  >;
  receipts?: {
    get(id: string): StoredReceipt | undefined | Promise<StoredReceipt | undefined>;
    put(receipt: StoredReceipt): unknown;
    findRequest(id: string): StoredReceipt | undefined | Promise<StoredReceipt | undefined>;
    list(): StoredReceipt[] | Promise<StoredReceipt[]>;
  };
  createTailer?: (threadId: string, thread: JsonRecord) => DesktopSessionTailer;
  metadata?: {
    models(tools: unknown): unknown;
    skills(cwd: string): unknown;
    plugins(): unknown;
    mcp(cwd: string): unknown;
    nativeGoal?(threadId: string): unknown;
  };
}
export interface DesktopSessionTailer extends EventEmitter {
  start(): unknown;
  stop(): unknown;
  poll(): unknown;
  snapshot(includeHistory?: boolean): unknown;
  turnEvidence?(turnId: string): DesktopTurnEvidence | undefined;
}

type ThreadTurn = JsonRecord & { id: string };
const TERMINAL = new Set(['completed', 'complete', 'failed', 'interrupted', 'cancelled', 'canceled']);
function hydrateReceipt(stored: StoredReceipt): DesktopDeliveryReceipt {
  return {
    ...stored,
    status:
      stored.state === 'timed-out'
        ? 'submitted'
        : (stored.state ??
          (stored.deliveryStatus === 'accepted'
            ? 'submitted'
            : stored.deliveryStatus === 'failed'
              ? 'failed'
              : 'unconfirmed')),
    updatedAt: stored.updatedAt ?? stored.createdAt,
    promptHash: stored.promptHash ?? '',
    preSendTurnIds: stored.preSendTurnIds ?? stored.baselineTurnIds ?? [],
  };
}
function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
function threadRecord(raw: JsonRecord): JsonRecord {
  return Object.keys(record(raw.thread)).length ? record(raw.thread) : raw;
}
function threadId(raw: JsonRecord): string | undefined {
  const thread = threadRecord(raw);
  return text(raw.threadId) ?? text(thread.id) ?? text(thread.threadId);
}
function turns(raw: JsonRecord): ThreadTurn[] {
  const thread = threadRecord(raw);
  const found = (Array.isArray(raw.turns) ? raw.turns : Array.isArray(thread.turns) ? thread.turns : []).map(record);
  for (const latest of [thread.latestTurn, raw.latestTurn, raw.turn]) {
    const turn = record(latest);
    if (text(turn.id) && !found.some((candidate) => candidate.id === turn.id)) found.push(turn);
  }
  return found.filter((turn): turn is ThreadTurn => typeof turn.id === 'string');
}
function turnId(raw: JsonRecord): string | undefined {
  return text(raw.turnId) ?? text(record(raw.turn).id);
}
function turnText(turn: JsonRecord): string {
  const direct = text(turn.output) ?? text(turn.text) ?? text(turn.response) ?? text(turn.last_agent_message);
  if (direct) return direct;
  if (!Array.isArray(turn.items)) return '';
  return turn.items
    .map(record)
    .filter((item) => ['agentMessage', 'agent_message', 'assistant_message'].includes(String(item.type)))
    .map((item) => {
      if (typeof item.text === 'string') return item.text;
      return Array.isArray(item.content)
        ? item.content
            .map(record)
            .map((part) => text(part.text) ?? '')
            .join('')
        : '';
    })
    .filter(Boolean)
    .join('\n');
}
function userPromptHash(turn: JsonRecord): string | undefined {
  const prompt = text(turn.prompt) ?? text(turn.userMessage);
  if (prompt) return createHash('sha256').update(prompt).digest('hex');
  if (!Array.isArray(turn.items)) return undefined;
  const messages = turn.items
    .map(record)
    .filter((item) => ['userMessage', 'user_message'].includes(String(item.type)) || item.role === 'user');
  if (messages.length !== 1) return undefined;
  const item = messages[0];
  const content =
    text(item.text) ??
    text(item.message) ??
    (Array.isArray(item.content)
      ? item.content
          .map(record)
          .map((part) => text(part.text) ?? '')
          .join('')
      : text(item.content));
  return content ? createHash('sha256').update(content).digest('hex') : undefined;
}

function matchesDelegation(receipt: DesktopDeliveryReceipt, echo: DesktopDelegation, executor?: string): boolean {
  // Older receipts did not persist the tool or the executor. A create has no
  // previous turn, native rollout or pre-send byte watermark.
  const tool =
    receipt.nativeTool ??
    (receipt.previousTurnId || receipt.rolloutPath || receipt.rolloutOffset || receipt.preSendTurnIds.length
      ? 'send_message_to_thread'
      : 'create_thread');
  return (
    echo.tool === tool &&
    echo.sourceThreadId === (receipt.sourceThreadId ?? executor) &&
    echo.promptHash === receipt.promptHash
  );
}

export class PersistentCodexDesktopSession extends EventEmitter implements ISession {
  readonly commandStyle = 'rpc' as const;
  readonly perSendModel = true;
  readonly forksConversation = true;
  readonly mcpTransports = [] as const;
  readonly asideUnavailable =
    'Codex Desktop has no read-only side-question surface. A throwaway Desktop thread cannot enforce read-only access.';
  sessionId?: string;
  private readonly options: DesktopSessionConfig;
  private readonly relay: NonNullable<DesktopSessionDependencies['relay']>;
  private receipts!: NonNullable<DesktopSessionDependencies['receipts']>;
  private readonly deps: DesktopSessionDependencies;
  private tailer?: DesktopSessionTailer;
  private project?: DesktopProject;
  private ready = false;
  private paused = false;
  private stopped = false;
  private startedAt: string | null = null;
  private cwd: string;
  private native: JsonRecord = {};
  private toolCatalog: Awaited<ReturnType<CodexDesktopRelay['listTools']>> = [];
  private sequence = 0;
  private mutationChain: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<string, DesktopDeliveryReceipt>();
  private readonly ownedTurns = new Map<string, string>();
  private readonly completed = new Set<string>();
  private readonly observers = new Set<AbortController>();
  private readonly history: Array<{ time: string; type: string; event: unknown }> = [];
  private readonly deferredExternal = new Map<string, ThreadTurn>();
  private readonly callbacks = new Map<string, Set<StreamCallbacks>>();
  private readonly streamedText = new Map<string, string>();
  private readonly turnUsage = new Map<string, JsonRecord>();
  private lastTailUsage = { input: 0, output: 0, cached: 0 };
  private mutationActive = false;
  private controller?: TurnGoalSession;
  private proposedGoal?: DesktopGoalOperation;
  private lastPromptTokens = 0;
  private readonly totals = {
    turns: 0,
    turnsSucceeded: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    costUsd: 0,
    lastActivity: null as string | null,
  };

  constructor(config: DesktopSessionConfig, dependencies: DesktopSessionDependencies = {}) {
    super();
    this.options = { ...config };
    this.cwd = config.cwd;
    this.deps = dependencies;
    this.relay = dependencies.relay ?? getCodexDesktopRelay();
    if (dependencies.receipts) this.receipts = dependencies.receipts;
  }
  get codexThreadId(): string | undefined {
    return this.sessionId;
  }
  get actualCwd(): string {
    return this.cwd;
  }
  get isReady(): boolean {
    return this.ready;
  }
  get isPaused(): boolean {
    return this.paused;
  }
  get isBusy(): boolean {
    if (this.mutationActive) return true;
    const thread = threadRecord(this.native);
    const status = String(record(thread.status).type ?? thread.status ?? '').toLowerCase();
    if (['active', 'running', 'inprogress', 'waitingonapproval', 'waitingonuserinput'].includes(status)) return true;
    if (status === 'idle') return false;
    return [...this.pending.values()].some((receipt) => ['submitted', 'running'].includes(receipt.status));
  }
  get desktopState(): JsonRecord {
    const rollout = record(this.tailer?.snapshot());
    return {
      threadId: this.sessionId,
      projectId: this.project?.projectId,
      cwd: this.cwd,
      relay: this.relay.status(),
      native: this.native,
      rollout,
      permissionSource: 'desktop-default',
      lastTurnPermissions: rollout.lastTurnPermissions,
      nativeGoal: this.nativeGoal,
      clawGoal: this.clawGoal,
      proposedGoal: this.proposedGoal,
      pendingInteraction: this.requiresUi(this.native)
        ? { kind: 'native-approval-or-input', source: 'codex-desktop', requiresDesktopUi: true, controllable: false }
        : this.proposedGoal
          ? {
              id: 'claw-goal-confirmation',
              kind: 'goal-confirmation',
              source: 'claw',
              objective: this.proposedGoal.objective,
            }
          : null,
      receipts: [...this.pending.values()],
      paused: this.paused,
      taskOwnership: 'codex-desktop',
      accountingScope: 'parent-thread',
      subagentTotals: rollout.subAgentTotals,
      costAccounting:
        'Native-reported cost when supplied; otherwise registry estimate (unknown model uses the documented gpt-5.5 fallback)',
      cancellation: 'Desktop UI required; stopping an observer does not cancel the native task',
      settingsScope: 'Model and effort changes apply to the next send, not the turn already running',
    };
  }
  get nativeGoal(): JsonRecord | null {
    const stored = this.sessionId
      ? this.deps.metadata?.nativeGoal
        ? this.deps.metadata.nativeGoal(this.sessionId)
        : readNativeThreadGoal(this.sessionId)
      : undefined;
    const goal = record(
      stored ?? record(this.tailer?.snapshot()).goal ?? threadRecord(this.native).goal ?? this.native.goal,
    );
    return Object.keys(goal).length ? { ...goal, ownership: 'native', controllable: false } : null;
  }
  get clawGoal(): GoalSnapshot | null {
    return this.controller?.goal ?? null;
  }
  get clawGoalSession(): TurnGoalSession {
    this.controller ??= new TurnGoalSession(this, () => this.sessionId);
    return this.controller;
  }

  async start(): Promise<this> {
    if (this.ready) return this;
    this.validateConfiguration();
    this.receipts ??= new DesktopReceiptStore();
    if (!this.options.resumeSessionId) {
      for (const stored of await this.receipts.list()) {
        if (
          stored.sessionName === this.options.name &&
          !stored.threadId &&
          ['pending_creation', 'unconfirmed'].includes(stored.deliveryStatus)
        )
          this.pending.set(stored.deliveryId, hydrateReceipt(stored));
      }
    }
    await this.relay.connect();
    this.toolCatalog = await this.relay.listTools();
    const { projects } = await this.relay.listProjects();
    const localProjects = projects.filter((project) => project.projectKind === 'local' && project.hostId === 'local');
    if (this.options.desktopProjectId || (!this.options.desktopProjectless && !this.options.resumeSessionId)) {
      this.project = matchDesktopProject(
        localProjects.map((project) => ({ ...project })),
        this.cwd,
        this.options.desktopProjectId,
      );
      if (!this.project) {
        throw new Error(
          'Codex Desktop requires exactly one saved local project matching cwd and desktopProjectId; remote, ambiguous, or mismatched projects are refused',
        );
      }
    }
    this.stopped = false;
    this.startedAt = new Date().toISOString();
    try {
      if (this.options.resumeSessionId) {
        let initial = await this.relay.readThread({ threadId: this.options.resumeSessionId, includeTurns: true });
        if (threadId(initial) !== this.options.resumeSessionId)
          throw new Error('Codex Desktop returned a different imported thread');
        if (this.options.forkSession) {
          const forked = await this.relay.forkThread({ threadId: this.options.resumeSessionId });
          if (!threadId(forked) || threadId(forked) === this.options.resumeSessionId)
            throw new Error('Codex Desktop did not return a new forked thread');
          initial = forked;
        }
        await this.bind(initial);
      }
      this.ready = true;
      this.emit(SESSION_EVENT.READY, { threadId: this.sessionId, lazy: !this.sessionId });
      return this;
    } catch (error) {
      this.tailer?.stop();
      this.ready = false;
      this.sessionId = undefined;
      this.native = {};
      throw error;
    }
  }

  private validateConfiguration(): void {
    const unsupported: string[] = [];
    if (this.options.permissionMode && !['acceptEdits', 'default'].includes(this.options.permissionMode))
      unsupported.push('permissionMode');
    const keys = [
      'sandboxMode',
      'restricted',
      'dangerouslySkipPermissions',
      'enableAutoMode',
      'baseUrl',
      'allowedTools',
      'disallowedTools',
      'tools',
      'mcpConfig',
      'mcpServers',
      'strictMcpConfig',
      'settingSources',
      'settings',
      'codexConfig',
      'codexProfile',
      'codexFeatures',
      'ignoreUserConfig',
      'ignoreRules',
      'launcher',
      'addDir',
      'instructionDirs',
      'agents',
      'agent',
      'systemPrompt',
      'appendSystemPrompt',
      'noSessionPersistence',
      'worktree',
    ] as const;
    for (const key of keys) {
      const value = this.options[key];
      if (value !== undefined && value !== false) unsupported.push(key);
    }
    if (unsupported.length) {
      throw new Error(
        `Codex Desktop cannot enforce per-session ${unsupported.join(', ')}. Configure policy in Desktop or use another engine; no task was submitted.`,
      );
    }
    if (this.options.forkSession && !this.options.resumeSessionId)
      throw new Error('forkSession requires resumeSessionId');
    if (this.options.desktopProjectless && this.options.desktopProjectId)
      throw new Error('desktopProjectless and desktopProjectId are mutually exclusive');
  }

  private async bind(raw: JsonRecord): Promise<void> {
    const id = threadId(raw);
    if (!id) throw new Error('Codex Desktop returned no thread id');
    this.tailer?.stop();
    this.sessionId = id;
    this.native = raw;
    const nativeThread = threadRecord(raw);
    if (nativeThread.hostId !== undefined && nativeThread.hostId !== 'local')
      throw new Error('Only local Codex Desktop threads can be managed');
    const nativeCwd = text(nativeThread.cwd) ?? text(raw.cwd);
    if (nativeCwd && this.project && !matchDesktopProject([{ ...this.project }], nativeCwd, this.project.projectId))
      throw new Error('Imported Desktop thread cwd conflicts with the explicitly selected project');
    if (nativeCwd) this.cwd = nativeCwd;
    for (const stored of await this.receipts.list()) {
      if (stored.threadId !== id) continue;
      const receipt = this.pending.get(stored.deliveryId) ?? hydrateReceipt(stored);
      this.pending.set(receipt.deliveryId, receipt);
      if (receipt.turnId) this.ownedTurns.set(receipt.turnId, receipt.deliveryId);
    }
    // Importing a thread observes history without counting old turns as new work.
    for (const turn of turns(raw)) {
      if (!this.ownedTurns.has(turn.id)) this.completed.add(turn.id);
    }
    this.tailer = this.deps.createTailer?.(id, raw) ?? new CodexDesktopRolloutTailer(id);
    this.tailer.on('event', (value: unknown) => {
      void this.onTailEvent(value).catch((error: unknown) =>
        this.desktopEvent('observation-error', { message: error instanceof Error ? error.message : String(error) }),
      );
    });
    this.tailer.start();
    const snapshot = record(this.tailer.snapshot());
    const totals = record(snapshot.totals);
    this.lastTailUsage = { input: number(totals.input), output: number(totals.output), cached: number(totals.cached) };
    if (text(snapshot.cwd)) this.cwd = String(snapshot.cwd);
    this.emit('thread-bound', { threadId: id, cwd: this.cwd });
    if (this.options.desktopOpenInApp) await this.open();
  }

  stop(): void {
    this.ready = false;
    this.stopped = true;
    this.tailer?.stop();
    this.controller?.detach();
    for (const observer of this.observers) observer.abort();
    this.emit(SESSION_EVENT.CLOSE, { observerStopped: true, nativeTaskCancelled: false });
  }
  pause(): void {
    this.paused = true;
    this.emit(SESSION_EVENT.PAUSED);
  }
  resume(): void {
    this.paused = false;
    this.emit(SESSION_EVENT.RESUMED);
  }

  async send(
    message: string | unknown[],
    options: DesktopSubmitOptions = {},
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    const receipt = await this.submitAsync(message, options);
    if (options.waitForComplete === false) {
      return {
        requestId: ++this.sequence,
        sent: receipt.status !== 'unconfirmed' && receipt.status !== 'failed',
        deliveryId: receipt.deliveryId,
      } as { requestId: number; sent: boolean };
    }
    return this.waitForReply(receipt.deliveryId, options);
  }

  async submitAsync(message: string | unknown[], options: DesktopSubmitOptions = {}): Promise<DesktopDeliveryReceipt> {
    const operation = this.mutationChain.then(() => this.submit(message, options));
    this.mutationChain = operation.catch(() => undefined);
    return operation;
  }

  private async submit(message: string | unknown[], options: DesktopSubmitOptions): Promise<DesktopDeliveryReceipt> {
    if (!this.ready || this.stopped) throw new Error('Codex Desktop session is not ready');
    if (this.paused) throw new Error('Codex Desktop session is paused');
    if (options.images?.length)
      throw new Error('Codex Desktop has no native image input surface; no task was submitted');
    if (typeof message !== 'string')
      throw new Error('Codex Desktop sends text only; structured/native image input is unavailable');
    if (options.fileReferences?.length && !options.allowFileReferences)
      throw new Error('File references require allowFileReferences; they are prompt text, not native attachments');
    let prompt = options.plan ? withPlanInstruction(message) : message;
    if (options.fileReferences?.length)
      prompt += `\n\nFile references (prompt text only):\n${options.fileReferences.map((file) => `- ${file}`).join('\n')}`;
    const promptHash = createHash('sha256').update(prompt).digest('hex');
    if (options.requestId) {
      const stored = await this.receipts.findRequest(options.requestId);
      const existing = stored ? (this.pending.get(stored.deliveryId) ?? hydrateReceipt(stored)) : undefined;
      if (existing) {
        if (
          existing.promptHash !== promptHash ||
          (existing.sessionName && existing.sessionName !== this.options.name) ||
          (this.sessionId && existing.threadId && existing.threadId !== this.sessionId)
        ) {
          throw new Error('requestId already identifies a different Codex Desktop delivery');
        }
        this.pending.set(existing.deliveryId, existing);
        if (!this.sessionId && existing.threadId)
          await this.bind(await this.relay.readThread({ threadId: existing.threadId, includeTurns: true }));
        return existing;
      }
    }
    if (
      !this.sessionId &&
      [...this.pending.values()].some((receipt) =>
        ['dispatched', 'submitted', 'running', 'unconfirmed'].includes(receipt.status),
      )
    ) {
      throw new Error(
        'A previous Desktop thread creation is pending or unconfirmed. Preserve its receipt and resolve it in Desktop before creating another thread.',
      );
    }
    const before = this.sessionId ? await this.readThread({ includeTurns: true }) : {};
    this.tailer?.poll();
    const watermark = record(this.tailer?.snapshot());
    const baseline = new Set(turns(before).map((turn) => turn.id));
    for (const value of [watermark.currentTurnId, watermark.lastTurnId]) if (text(value)) baseline.add(String(value));
    const receipt: DesktopDeliveryReceipt = {
      deliveryId: randomUUID(),
      nativeTool: this.sessionId ? 'send_message_to_thread' : 'create_thread',
      sourceThreadId: text(this.relay.status().executorThreadId),
      requestId: options.requestId,
      threadId: this.sessionId,
      status: 'prepared',
      deliveryStatus: 'prepared',
      sessionName: this.options.name,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      promptHash,
      preSendTurnIds: [...baseline],
      previousTurnId: text(watermark.lastTurnId) ?? turns(before).at(-1)?.id,
      rolloutPath: text(watermark.rolloutPath),
      rolloutOffset: number(watermark.rolloutOffset),
      afterCursor: text(record(before.page).nextCursor) ?? text(before.cursor),
      model: options.model ?? this.options.model,
      deliveryMode: options.deliveryMode,
    };
    await this.saveReceipt(receipt);
    // A durable dispatched marker must precede the mutation. A disconnect from
    // this point onward is ambiguous and MUST NOT cause an automatic retry.
    receipt.status = 'dispatched';
    await this.saveReceipt(receipt);
    this.mutationActive = true;
    try {
      const settings: JsonRecord = {};
      const model = options.model ?? this.options.model;
      const effort = options.effort ?? this.options.effort;
      if (model) settings.model = model;
      if (effort && effort !== 'auto') settings.thinking = effort;
      const raw = this.sessionId
        ? await this.relay.sendMessageToThread({ threadId: this.sessionId, prompt, ...settings })
        : await this.relay.createThread({
            prompt,
            ...settings,
            target: this.project
              ? { type: 'project', projectId: this.project.projectId, environment: { type: 'local' } }
              : {
                  type: 'projectless',
                  ...(this.options.desktopDirectoryName ? { directoryName: this.options.desktopDirectoryName } : {}),
                },
            ...(this.options.desktopThreadTitle ? { title: this.options.desktopThreadTitle } : {}),
          });
      if (!this.sessionId && !threadId(raw) && text(raw.clientThreadId)) {
        receipt.clientThreadId = text(raw.clientThreadId);
        receipt.deliveryStatus = 'pending_creation';
        receipt.status = 'unconfirmed';
        receipt.error = 'Desktop is still creating this thread. Preserve this receipt; do not create or resend again.';
        await this.saveReceipt(receipt);
        return receipt;
      }
      if (!this.sessionId) await this.bind(raw);
      receipt.threadId = this.sessionId;
      const nativeTurnId = turnId(raw);
      if (nativeTurnId && !receipt.preSendTurnIds.includes(nativeTurnId)) {
        receipt.turnId = nativeTurnId;
        receipt.status = 'submitted';
        this.ownedTurns.set(nativeTurnId, receipt.deliveryId);
        // Creation may have returned the completed first turn; it is ours, not
        // historical, even though bind seeded the imported-history watermark.
        this.completed.delete(nativeTurnId);
      } else {
        receipt.status = 'submitted';
        receipt.error =
          'Awaiting an exact new post-watermark turn with this delivery prompt hash; never accept an unrelated latest turn.';
      }
      await this.saveReceipt(receipt);
      await this.observe(raw);
    } catch (error) {
      receipt.status = 'unconfirmed';
      receipt.error = `Native delivery may have occurred: ${error instanceof Error ? error.message : String(error)}. Do not resend automatically.`;
      await this.saveReceipt(receipt);
    } finally {
      this.mutationActive = false;
      for (const turn of this.deferredExternal.values()) await this.observeTurn(turn);
      this.deferredExternal.clear();
    }
    this.desktopEvent('delivery', receipt);
    return receipt;
  }

  private async saveReceipt(receipt: DesktopDeliveryReceipt): Promise<void> {
    receipt.updatedAt = new Date().toISOString();
    receipt.state = receipt.status;
    if (receipt.deliveryStatus !== 'pending_creation') {
      receipt.deliveryStatus = ['submitted', 'running', 'completed'].includes(receipt.status)
        ? 'accepted'
        : receipt.status === 'failed'
          ? 'failed'
          : receipt.status === 'prepared'
            ? 'prepared'
            : 'unconfirmed';
    }
    await this.receipts.put(receipt);
    this.pending.set(receipt.deliveryId, receipt);
  }

  async waitForReply(deliveryId: string, options: DesktopWaitOptions = {}): Promise<TurnResult> {
    const stored = await this.receipts.get(deliveryId);
    const receipt = this.pending.get(deliveryId) ?? (stored ? hydrateReceipt(stored) : undefined);
    if (!receipt) throw new Error(`Unknown Codex Desktop delivery: ${deliveryId}`);
    this.pending.set(deliveryId, receipt);
    if (receipt.outcome) return receipt.outcome;
    if (!receipt.threadId)
      return this.observerResult(
        receipt,
        receipt.deliveryStatus === 'pending_creation' ? 'pending-creation' : 'unconfirmed',
        receipt.error ?? 'Delivery has no native thread id',
      );
    if (this.sessionId !== receipt.threadId)
      throw new Error('Delivery belongs to a different Desktop thread; import that thread before observing');
    if (options.callbacks) {
      const listeners = this.callbacks.get(deliveryId) ?? new Set<StreamCallbacks>();
      listeners.add(options.callbacks);
      this.callbacks.set(deliveryId, listeners);
    }
    const observer = new AbortController();
    this.observers.add(observer);
    const cancel = () => observer.abort();
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) observer.abort();
    const deadline = Date.now() + Math.max(0, options.timeout ?? TURN_TIMEOUT_MS);
    try {
      while (!observer.signal.aborted && !this.stopped && Date.now() < deadline) {
        const raw = await this.boundedRead(
          receipt.threadId,
          Math.min(10_000, deadline - Date.now()),
          observer.signal,
          !receipt.turnId,
        );
        if (raw) await this.observe(raw, options.callbacks, receipt.turnId);
        const current = this.pending.get(deliveryId) ?? receipt;
        if (current.outcome) return current.outcome;
        if (this.requiresUi(this.native))
          return this.observerResult(
            current,
            'requires-desktop-ui',
            'Native approval or user input must be answered in the Codex Desktop UI',
          );
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          await this.bounded(
            this.relay.waitThreads(
              [{ threadId: receipt.threadId, ...(receipt.afterCursor ? { afterCursor: receipt.afterCursor } : {}) }],
              Math.min(10_000, remaining),
              observer.signal,
            ),
            Math.min(10_000, remaining),
            observer.signal,
          );
        } catch {
          // wait_threads is only a wakeup hint. The authoritative read and exact
          // turn id remain the fallback after timeout/unsupported-tool errors.
        }
        if (Date.now() < deadline && !observer.signal.aborted)
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, deadline - Date.now())));
      }
      return this.observerResult(
        receipt,
        observer.signal.aborted || this.stopped
          ? 'observer-stopped'
          : receipt.turnId
            ? 'observer-timeout'
            : 'observation-unavailable',
        'Only the reply observer stopped. The native Desktop task was not cancelled; continue with this deliveryId or use Desktop UI.',
      );
    } finally {
      this.observers.delete(observer);
      options.signal?.removeEventListener('abort', cancel);
      if (options.callbacks) this.callbacks.get(deliveryId)?.delete(options.callbacks);
      if (!this.callbacks.get(deliveryId)?.size) this.callbacks.delete(deliveryId);
    }
  }

  private async boundedRead(
    id: string,
    timeout: number,
    signal: AbortSignal,
    needEcho: boolean,
  ): Promise<JsonRecord | undefined> {
    try {
      // read_thread omits the delegated input by default. Request it only
      // until the receipt has an exact native turn identity.
      return await this.bounded(
        this.relay.readThread({
          threadId: id,
          includeTurns: true,
          ...(needEcho ? { includeOutputs: true, itemLimit: 100, maxOutputCharsPerItem: 20000 } : {}),
        }),
        timeout,
        signal,
      );
    } catch {
      return undefined;
    }
  }
  private bounded<T>(promise: Promise<T>, timeout: number, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const cancel = () => finish(new Error('Desktop observer stopped'));
      const timer = setTimeout(() => finish(new Error('Desktop observation timed out')), Math.max(0, timeout));
      const finish = (error?: Error, value?: T) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        if (error) reject(error);
        else resolve(value as T);
      };
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      promise.then(
        (value) => finish(undefined, value),
        (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  }
  private observerResult(receipt: DesktopDeliveryReceipt, status: string, reason: string): TurnResult {
    return {
      text: '',
      event: {
        type: 'result',
        subtype: status,
        is_error: true,
        result: reason,
        deliveryId: receipt.deliveryId,
        threadId: receipt.threadId,
        turnId: receipt.turnId,
        deliveryStatus: receipt.status,
        nativeTaskCancelled: false,
        requiresDesktopUi: status === 'requires-desktop-ui',
      },
    };
  }

  private requiresUi(raw: JsonRecord): boolean {
    const thread = threadRecord(raw);
    const status = String(record(thread.status).type ?? thread.status ?? '').toLowerCase();
    return (
      [
        'waitingonapproval',
        'waitingonuserinput',
        'waitingforapproval',
        'waiting_for_approval',
        'waitingforinput',
        'waiting_for_input',
        'requires_input',
      ].includes(status) ||
      (Array.isArray(thread.pendingInteractions) && thread.pendingInteractions.length > 0) ||
      Object.keys(record(thread.pendingApproval ?? thread.pendingInput)).length > 0
    );
  }

  private async observe(raw: JsonRecord, callbacks?: StreamCallbacks, expectedTurnId?: string): Promise<void> {
    if (threadId(raw) && threadId(raw) !== this.sessionId) return;
    const candidates = turns(raw);
    const pending = [...this.pending.values()].filter((r) => r.threadId === this.sessionId && !r.turnId && !r.outcome);
    // Extra tool outputs requested for correlation do not belong in status snapshots.
    this.native = pending.length && Array.isArray(raw.turns) ? { ...raw, turns: undefined } : raw;
    const eligible = (r: DesktopDeliveryReceipt, turn: ThreadTurn) =>
      !this.ownedTurns.has(turn.id) &&
      r.previousTurnId !== turn.id &&
      !r.preSendTurnIds.includes(turn.id) &&
      this.matchesPrompt(turn, r);
    for (const receipt of pending) {
      const matches = candidates.filter((turn) => eligible(receipt, turn));
      if (matches.length !== 1) continue;
      if (pending.some((other) => other !== receipt && !other.turnId && eligible(other, matches[0]))) continue;
      receipt.turnId = matches[0].id;
      receipt.status = 'submitted';
      receipt.error = undefined;
      this.ownedTurns.set(receipt.turnId, receipt.deliveryId);
      this.completed.delete(receipt.turnId);
      await this.saveReceipt(receipt);
    }
    for (const turn of candidates) await this.observeTurn(turn, callbacks, expectedTurnId);
  }
  private matchesPrompt(turn: ThreadTurn, receipt: DesktopDeliveryReceipt): boolean {
    const items = Array.isArray(turn.items) ? turn.items.map(record) : [];
    if (
      text(turn.prompt) ||
      text(turn.userMessage) ||
      items.some((item) => item.type === 'userMessage' || item.type === 'user_message' || item.role === 'user')
    ) {
      return userPromptHash(turn) === receipt.promptHash;
    }
    const local = this.tailer?.turnEvidence?.(turn.id)?.delegation;
    const echoes = items.map(delegationEcho).filter((e): e is DesktopDelegation => !!e);
    if (local === null || echoes.length > 1) return false;
    const echo = echoes[0] ?? local;
    if (!echo) return false;
    const source = receipt.sourceThreadId ?? text(this.relay.status().executorThreadId);
    return matchesDelegation(receipt, echo, source) && (!local || matchesDelegation(receipt, local, source));
  }
  private async observeTurn(turn: ThreadTurn, callbacks?: StreamCallbacks, expectedTurnId?: string): Promise<void> {
    if (this.completed.has(turn.id) || !TERMINAL.has(String(turn.status).toLowerCase())) return;
    const deliveryId = this.ownedTurns.get(turn.id);
    if (!deliveryId && this.mutationActive) {
      this.deferredExternal.set(turn.id, turn);
      return;
    }
    this.completed.add(turn.id);
    const status = String(turn.status).toLowerCase();
    const ok = status === 'completed' || status === 'complete';
    const output = turnText(turn) || this.streamedText.get(turn.id) || '';
    const usage = record(turn.usage ?? turn.tokenUsage ?? this.turnUsage.get(turn.id));
    const tokensIn = number(usage.inputTokens ?? usage.input_tokens);
    const tokensOut = number(usage.outputTokens ?? usage.output_tokens);
    const cached = number(usage.cachedInputTokens ?? usage.cached_input_tokens);
    const model =
      text(turn.model) ??
      (deliveryId ? this.pending.get(deliveryId)?.model : undefined) ??
      this.observedModel() ??
      this.options.model;
    const pricing = getModelPricing(model, 'gpt-5.5');
    const cost =
      number(usage.costUsd) ||
      ((tokensIn - cached) * pricing.input + cached * (pricing.cached ?? pricing.input) + tokensOut * pricing.output) /
        1_000_000;
    this.totals.turns++;
    if (deliveryId && ok) this.totals.turnsSucceeded++;
    this.totals.tokensIn += tokensIn;
    this.totals.tokensOut += tokensOut;
    this.totals.cachedTokens += cached;
    this.totals.costUsd += cost;
    this.lastPromptTokens = tokensIn;
    this.totals.lastActivity = new Date().toISOString();
    const event: StreamEvent = {
      type: 'result',
      subtype: ok ? 'success' : status,
      is_error: !ok,
      result: output,
      session_id: this.sessionId,
      turnId: turn.id,
      model,
      turnPermissions: this.tailer?.turnEvidence?.(turn.id)?.permissions,
      deliveryId,
      usage: { input_tokens: tokensIn, output_tokens: tokensOut, cached_input_tokens: cached },
      total_cost_usd: cost,
      costSource: typeof usage.costUsd === 'number' ? 'native-reported' : 'registry-estimate',
      pricingFallback: 'gpt-5.5 when model is not in the registry',
      accountingScope: 'parent-thread',
      error: turn.error,
    };
    const result: TurnResult = { text: output, event };
    if (deliveryId) {
      const stored = await this.receipts.get(deliveryId);
      const receipt = this.pending.get(deliveryId) ?? (stored ? hydrateReceipt(stored) : undefined);
      if (receipt) {
        receipt.status = ok ? 'completed' : 'failed';
        receipt.outcome = result;
        await this.saveReceipt(receipt);
      }
    }
    this.addHistory('result', event);
    if (!this.streamedText.has(turn.id)) {
      if (deliveryId && (!expectedTurnId || expectedTurnId === turn.id)) callbacks?.onText?.(output);
      this.emit(SESSION_EVENT.TEXT, output);
    }
    this.emit(deliveryId ? SESSION_EVENT.RESULT : SESSION_EVENT.UNSOLICITED_RESULT, result);
    this.desktopEvent('turn-completed', { turnId: turn.id, owned: Boolean(deliveryId), result });
  }

  private async onTailEvent(value: unknown): Promise<void> {
    const event = record(value);
    const type = String(event.type ?? 'rollout');
    this.desktopEvent(type, event);
    if (event.historical) return;
    const id = text(event.turnId);
    const payload = record(event.payload);
    if (!id) return;
    const echo = type === 'tool_result' ? delegationEcho(payload) : undefined;
    if ((type === 'user_message' || echo) && !this.ownedTurns.has(id)) {
      // A native user echo after the durable byte watermark can identify the
      // exact turn even when create/send returned only a thread id.
      const snapshot = record(this.tailer?.snapshot(false));
      const echoed = type === 'user_message' ? (text(payload.message) ?? text(payload.text)) : undefined;
      if (echoed || echo) {
        const hash = echoed ? createHash('sha256').update(echoed).digest('hex') : undefined;
        const candidates = [...this.pending.values()].filter(
          (receipt) =>
            receipt.threadId === this.sessionId &&
            !receipt.turnId &&
            !receipt.outcome &&
            (echo
              ? matchesDelegation(receipt, echo, receipt.sourceThreadId ?? text(this.relay.status().executorThreadId))
              : receipt.promptHash === hash) &&
            receipt.previousTurnId !== id &&
            !receipt.preSendTurnIds.includes(id) &&
            number(snapshot.rolloutOffset) > (receipt.rolloutOffset ?? -1),
        );
        if (candidates.length === 1) {
          const receipt = candidates[0];
          receipt.turnId = id;
          receipt.status = 'submitted';
          receipt.error = undefined;
          this.ownedTurns.set(id, receipt.deliveryId);
          this.completed.delete(id);
          await this.saveReceipt(receipt);
        }
      }
    }
    if (echo) return;
    if (type === 'token_count') {
      const totals = record(record(this.tailer?.snapshot()).totals);
      const current = { input: number(totals.input), output: number(totals.output), cached: number(totals.cached) };
      const previous = this.turnUsage.get(id) ?? {};
      this.turnUsage.set(id, {
        inputTokens: number(previous.inputTokens) + Math.max(0, current.input - this.lastTailUsage.input),
        outputTokens: number(previous.outputTokens) + Math.max(0, current.output - this.lastTailUsage.output),
        cachedInputTokens: number(previous.cachedInputTokens) + Math.max(0, current.cached - this.lastTailUsage.cached),
      });
      this.lastTailUsage = current;
    }
    const delivery = this.ownedTurns.get(id);
    const listeners = delivery ? this.callbacks.get(delivery) : undefined;
    if (type === 'agent_message' || type === 'text' || type === 'text_delta') {
      const delta = text(payload.delta) ?? text(payload.message) ?? text(payload.text);
      if (delta) {
        this.streamedText.set(id, type === 'text_delta' ? (this.streamedText.get(id) ?? '') + delta : delta);
        if (delivery) {
          for (const listener of listeners ?? []) listener.onText?.(delta);
          this.emit(SESSION_EVENT.TEXT, delta);
        }
      }
    }
    if (type === 'tool_call' || type === 'tool_result') {
      if (type === 'tool_call') this.totals.toolCalls++;
      if (type === 'tool_result' && (payload.is_error === true || payload.isError === true)) this.totals.toolErrors++;
      if (delivery) {
        for (const listener of listeners ?? []) {
          if (type === 'tool_call') listener.onToolUse?.(payload);
          else listener.onToolResult?.(payload);
        }
        this.emit(type === 'tool_result' ? SESSION_EVENT.TOOL_RESULT : SESSION_EVENT.TOOL_USE, payload);
      }
    }
    if (type === 'task_complete' || type === 'turn_complete' || type === 'turn_aborted') {
      await this.observeTurn({
        ...payload,
        id,
        status: payload.status ?? (type === 'turn_aborted' ? 'interrupted' : 'completed'),
      });
    }
  }
  private desktopEvent(type: string, event: unknown): void {
    this.emit('desktop-event', { type, event });
  }
  private addHistory(type: string, event: unknown): void {
    this.history.push({ time: new Date().toISOString(), type, event });
    if (this.history.length > MAX_HISTORY_ITEMS) this.history.shift();
  }

  async readThread(options: JsonRecord = {}): Promise<JsonRecord> {
    if (!this.sessionId) throw new Error('Codex Desktop has no bound thread yet');
    const raw = await this.relay.readThread({ ...options, threadId: this.sessionId });
    if (threadId(raw) && threadId(raw) !== this.sessionId)
      throw new Error('Codex Desktop read returned a different thread');
    this.native = raw;
    return raw;
  }
  async listThreads(options: JsonRecord = {}): Promise<JsonRecord> {
    return this.relay.listThreads(options);
  }
  async listModels(): Promise<JsonRecord> {
    return {
      models: this.deps.metadata?.models(this.toolCatalog) ?? loadDesktopModelCatalog(this.toolCatalog),
      source: 'desktop-tools-and-model-cache',
    };
  }
  async forkThread(options: JsonRecord = {}): Promise<JsonRecord> {
    if (!this.sessionId) throw new Error('Codex Desktop has no thread to fork');
    const raw = await this.relay.forkThread({ ...options, threadId: this.sessionId });
    if (!threadId(raw) || threadId(raw) === this.sessionId)
      throw new Error('Codex Desktop did not return a new forked thread');
    await this.bind(raw);
    return raw;
  }
  async rename(title: string): Promise<JsonRecord> {
    if (!this.sessionId) {
      this.options.desktopThreadTitle = title;
      return { title, appliesTo: 'next-thread' };
    }
    return this.relay.setThreadTitle(this.sessionId, title);
  }
  async open(): Promise<JsonRecord> {
    if (!this.sessionId) throw new Error('Codex Desktop has no thread to open');
    return this.relay.navigateToThread(this.sessionId);
  }
  async inspect(options: JsonRecord = {}): Promise<JsonRecord> {
    if (this.sessionId) await this.readThread(options);
    return this.desktopState;
  }
  async attachments(action: 'list' | 'create' | 'remove' = 'list', payload: JsonRecord = {}): Promise<JsonRecord> {
    if (!this.sessionId) throw new Error('Codex Desktop has no thread for attachments');
    // Native attachment tools act on calling-thread context. Never permit the
    // caller to replace target/context ids and mutate an unrelated Desktop tab.
    if (
      ['threadId', 'targetThreadId', 'contextThreadId'].some(
        (key) => payload[key] !== undefined && payload[key] !== this.sessionId,
      )
    )
      throw new Error('Attachments must target this managed Desktop thread');
    if (action === 'list') return this.relay.listAttachments(this.sessionId);
    if (action === 'create') return this.relay.createAttachment(this.sessionId, payload);
    return this.relay.removeAttachment(this.sessionId, payload);
  }
  async respondInteraction(options: DesktopRespondOptions = {}): Promise<JsonRecord> {
    const response = record(options.response);
    const clawConfirmation =
      this.proposedGoal &&
      !this.requiresUi(this.native) &&
      (!options.interactionId || options.interactionId === 'claw-goal-confirmation');
    if (clawConfirmation && response.action === 'reject') {
      await this.clearGoal();
      return { responded: true, source: 'claw', kind: 'goal-confirmation', rejected: true };
    }
    if (clawConfirmation && response.action === 'approve') {
      return { responded: true, source: 'claw', kind: 'goal-confirmation', clawGoal: await this.confirmGoal() };
    }
    if (this.requiresUi(this.native) || options.interactionId) {
      let opened = false;
      if (response.openInDesktop !== false && this.sessionId) {
        try {
          await this.open();
          opened = true;
        } catch {
          /* Still report the required manual action. */
        }
      }
      return {
        responded: false,
        requiresDesktopUi: true,
        opened,
        source: 'codex-desktop',
        kind: 'native-approval-or-input',
        reason:
          'The relay cannot answer native approval or input. Respond in Codex Desktop; prompt text is not approval.',
      };
    }
    if (response.action === 'answer' && text(response.text) && !this.isBusy) {
      return {
        responded: true,
        source: 'claw',
        kind: 'conversational-follow-up',
        ...(await this.followUp(String(response.text))),
      };
    }
    return {
      responded: false,
      requiresDesktopUi: true,
      source: 'codex-desktop',
      kind: 'native-approval-or-input',
      reason: 'No confirmed conversational interaction is available. Native requests require Desktop UI.',
    };
  }
  async interrupt(): Promise<JsonRecord> {
    return {
      interrupted: false,
      requiresDesktopUi: true,
      reason: 'Codex Desktop owns the native task. Use Desktop UI to interrupt it; observer timeouts do not cancel it.',
    };
  }
  async followUp(
    message: string,
    options: DesktopSubmitOptions = {},
  ): Promise<{
    steered: false;
    queuedAsFollowUp: true;
    deliveryMode: 'follow-up-message';
    receipt: DesktopDeliveryReceipt;
  }> {
    const receipt = await this.submitAsync(message, { ...options, deliveryMode: 'follow-up-message' });
    return { steered: false, queuedAsFollowUp: true, deliveryMode: 'follow-up-message', receipt };
  }
  async steer(
    message: string,
    options: DesktopSubmitOptions = {},
  ): Promise<{
    steered: false;
    queuedAsFollowUp: true;
    deliveryMode: 'follow-up-message';
    receipt: DesktopDeliveryReceipt;
  }> {
    return this.followUp(message, options);
  }

  async setGoal(value: string | DesktopGoalOperation): Promise<JsonRecord> {
    this.proposedGoal = typeof value === 'string' ? { objective: value } : { ...value };
    if (!this.proposedGoal.objective.trim()) throw new Error('Goal objective must not be empty');
    return { ownership: 'claw-managed', confirmed: false, proposal: this.proposedGoal, nativeGoal: this.nativeGoal };
  }
  async confirmGoal(
    starter: (goal: DesktopGoalOperation) => Promise<GoalSnapshot> = (goal) => this.clawGoalSession.setGoal(goal),
  ): Promise<GoalSnapshot> {
    if (!this.proposedGoal) throw new Error('No proposed Claw-managed goal to confirm');
    const goal = this.proposedGoal;
    const snapshot = await starter(goal);
    this.proposedGoal = undefined;
    return snapshot;
  }
  async getGoal(): Promise<JsonRecord> {
    return {
      ownership: 'claw-managed',
      clawGoal: await this.clawGoalSession.getGoal(),
      goal: this.clawGoalSession.goal,
      proposal: this.proposedGoal,
      nativeGoal: this.nativeGoal,
    };
  }
  async updateGoal(value: string | DesktopGoalOperation): Promise<JsonRecord> {
    return this.setGoal(value);
  }
  async pauseGoal(): Promise<GoalSnapshot> {
    return this.clawGoalSession.setGoal({ status: 'paused' });
  }
  async resumeGoal(): Promise<GoalSnapshot> {
    return this.clawGoalSession.setGoal({ status: 'active' });
  }
  async clearGoal(): Promise<void> {
    this.proposedGoal = undefined;
    await this.clawGoalSession.clearGoal();
  }

  async newConversation(): Promise<void> {
    if (this.isBusy) throw new Error('Cannot leave a Desktop thread with a native task still running');
    this.tailer?.stop();
    this.sessionId = undefined;
    this.native = {};
    this.pending.clear();
    this.completed.clear();
    this.ownedTurns.clear();
  }
  async compact(_summary?: string): Promise<TurnResult> {
    return {
      text: 'Codex Desktop manages its own context; native compaction is unavailable through this relay.',
      event: { type: 'result', compacted: false },
    };
  }
  getEffort(): EffortLevel {
    return this.options.effort ?? 'auto';
  }
  setEffort(level: EffortLevel): void {
    this.options.effort = level;
  }
  resolveModel(alias: string): string {
    return resolveAlias(alias);
  }
  async setModelLive(model: string): Promise<boolean> {
    this.options.model = model;
    this.desktopEvent('settings-updated', { model, appliesTo: 'next-send', affectsRunningTurn: false });
    return true;
  }
  async setEffortLive(level: EffortLevel): Promise<boolean> {
    this.setEffort(level);
    this.desktopEvent('settings-updated', { effort: level, appliesTo: 'next-send', affectsRunningTurn: false });
    return true;
  }
  async contextBreakdown(): Promise<ContextBreakdown | undefined> {
    const context = record(threadRecord(this.native).contextUsage ?? threadRecord(this.native).tokenUsage);
    const totalTokens = number(context.totalTokens ?? context.total_tokens) || this.lastPromptTokens;
    if (!totalTokens) return undefined;
    return {
      totalTokens,
      windowTokens:
        number(context.contextWindow ?? context.context_window) ||
        getContextWindow(this.observedModel() ?? this.options.model ?? 'gpt-5.5'),
    };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    const snapshot = record(this.tailer?.snapshot(false));
    const window =
      number(snapshot.contextWindow) ||
      getContextWindow(
        text(threadRecord(this.native).model) ?? text(snapshot.model) ?? this.options.model ?? 'gpt-5.5',
      );
    const nativePercent = threadRecord(this.native).contextPercent ?? snapshot.contextPercent;
    return {
      ...this.totals,
      isReady: this.ready,
      startTime: this.startedAt,
      contextPercent:
        typeof nativePercent === 'number'
          ? Math.max(0, Math.min(100, nativePercent))
          : Math.min(100, Math.round((this.lastPromptTokens / window) * 100)),
      retries: 0,
      sessionId: this.sessionId,
      codexThreadId: this.sessionId,
      uptime: this.startedAt ? Math.round((Date.now() - Date.parse(this.startedAt)) / 1000) : 0,
    };
  }
  getHistory(limit = DEFAULT_HISTORY_LIMIT): Array<{ time: string; type: string; event: unknown }> {
    return this.history.slice(-limit);
  }
  private observedModel(): string | undefined {
    return text(threadRecord(this.native).model) ?? text(record(this.tailer?.snapshot(false)).model);
  }
  getCost(): CostBreakdown {
    const model = this.observedModel() ?? this.options.model;
    // The pricing fallback must never be reported as the thread's identity.
    const p = getModelPricing(model, 'gpt-5.5');
    const inputCost = ((this.totals.tokensIn - this.totals.cachedTokens) * p.input) / 1_000_000;
    const cachedCost = (this.totals.cachedTokens * (p.cached ?? p.input)) / 1_000_000;
    const outputCost = (this.totals.tokensOut * p.output) / 1_000_000;
    return {
      model: model ?? 'default',
      tokensIn: this.totals.tokensIn,
      tokensOut: this.totals.tokensOut,
      cachedTokens: this.totals.cachedTokens,
      pricing: { inputPer1M: p.input, outputPer1M: p.output, cachedPer1M: p.cached },
      breakdown: { inputCost, cachedCost, outputCost },
      totalUsd: this.totals.costUsd,
    };
  }

  async listCommands(): Promise<EngineCommand[]> {
    return [
      ...[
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
        'rename',
      ].map((name): EngineCommand => ({ name, source: 'rpc', startsTurn: false })),
      ...['init', 'review', 'plan'].map((name): EngineCommand => ({ name, source: 'builtin', startsTurn: true })),
    ];
  }
  async runCommand(
    name: string,
    args = '',
    options: { timeout?: number; callbacks?: StreamCallbacks } = {},
  ): Promise<CommandOutcome> {
    name = name.replace(/^\//, '');
    try {
      let data: unknown;
      if (name === 'init' || name === 'review' || name === 'plan' || name.startsWith('$')) {
        const prompt =
          name === 'init'
            ? CODEX_INIT_PROMPT
            : name === 'review'
              ? `Review the current code changes for bugs, regressions, and missing tests. ${args}`
              : name === 'plan'
                ? withPlanInstruction(args)
                : `${name} ${args}`;
        const result = await this.send(prompt, options);
        if ('text' in result)
          return { name, ok: !result.event.is_error, text: result.text, data: result.event, startedTurn: true };
      } else if (name === 'status') data = this.desktopState;
      else if (name === 'thread') data = await this.readThread({ includeTurns: true });
      else if (name === 'projects') data = await this.relay.listProjects();
      else if (name === 'open') data = await this.open();
      else if (name === 'rename') data = await this.rename(args);
      else if (name === 'terminal') {
        if (!this.sessionId) throw new Error('No bound Desktop thread');
        data = await this.relay.readThreadTerminal(this.sessionId);
      } else if (name === 'attachments') data = await this.attachments();
      else if (name === 'models' || name === 'model') data = await this.listModels();
      else if (name === 'skills') data = this.deps.metadata?.skills(this.cwd) ?? listDesktopSkills(this.cwd);
      else if (name === 'plugins') data = this.deps.metadata?.plugins() ?? listDesktopPlugins();
      else if (name === 'mcp')
        data = {
          servers: this.deps.metadata?.mcp(this.cwd) ?? listDesktopMcpConfig(this.cwd),
          runtimeStatus: 'unknown',
          note: 'Read-only configured metadata, not a runtime health check',
        };
      else if (name === 'items') data = await this.readThread({ includeTurns: true, includeOutputs: true });
      else if (name === 'rollout') data = this.tailer?.snapshot() ?? { available: false };
      else if (name === 'subagents') data = record(this.tailer?.snapshot()).subAgents ?? [];
      else throw new Error(`Unknown Codex Desktop command: ${name}`);
      return { name, ok: true, text: JSON.stringify(data, null, 2), data, startedTurn: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { name, ok: false, text: message, error: message, startedTurn: false };
    }
  }
}

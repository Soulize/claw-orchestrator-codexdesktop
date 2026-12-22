/** Read-only Codex Desktop metadata and rollout observation. Never opens Desktop IPC. */
import { EventEmitter } from 'node:events';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomUUID } from 'node:crypto';
import { findCodexRollout, readFileSlice, subAgentThreadIds, type CodexTokenTotals } from './codex-rollout.js';
import { withFileLock } from './kernel/file-lock.js';

type Row = Record<string, unknown>;
const object = (v: unknown): Row => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const number = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const field = (r: Row, ...keys: string[]): unknown => keys.map((k) => r[k]).find((v) => v !== undefined && v !== null);

export function desktopCodexHome(): string {
  return process.env.CODEX_HOME || path.join(homedir(), '.codex');
}
export function stripWinExtendedPrefix(p: string): string {
  if (/^\\\\\?\\UNC\\/i.test(p)) return `\\\\${p.slice(8)}`;
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}
/** Existing absolute local paths only: no basename, ancestor, URI or fuzzy fallback. */
export function canonicalizeDesktopPath(p: string): string | undefined {
  p = stripWinExtendedPrefix(p);
  if (!p || p.includes('\0') || /^[a-z][a-z\d+.-]*:\/\//i.test(p) || !path.isAbsolute(p)) return undefined;
  try {
    const resolved = stripWinExtendedPrefix(realpathSync.native(p));
    return process.platform === 'win32' ? path.normalize(resolved).toLowerCase() : path.normalize(resolved);
  } catch {
    return undefined;
  }
}
export interface DesktopProject {
  id?: string;
  projectId?: string;
  path?: string;
  rootPath?: string;
  cwd?: string;
  type?: string;
  kind?: string;
  isLocal?: boolean;
  projectKind?: string;
  hostId?: string;
  saved?: boolean;
  [key: string]: unknown;
}
export function matchDesktopProject<T extends DesktopProject>(
  projects: readonly T[],
  cwd: string,
  projectId?: string,
): T | undefined {
  const canonical = canonicalizeDesktopPath(cwd);
  if (!canonical) return undefined;
  const matches = projects.filter((project) => {
    if (project.saved === false || project.isLocal === false || !text(project.projectId ?? project.id)) return false;
    // A path-shaped object is not proof this is a saved local Desktop project.
    if (project.projectKind !== 'local' || project.hostId !== 'local') return false;
    const kind = project.type ?? project.kind;
    if (kind && !['local', 'project', 'folder', 'workspace'].includes(kind.toLowerCase())) return false;
    if (projectId && (project.id ?? project.projectId) !== projectId) return false;
    const root = project.rootPath ?? project.path ?? project.cwd;
    return typeof root === 'string' && canonicalizeDesktopPath(root) === canonical;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export interface DesktopThreadRecord {
  id: string;
  title: string;
  cwd: string;
  model?: string;
  effort?: string;
  rolloutPath?: string;
  archived?: boolean;
  projectId?: string;
  createdAt?: string | number;
  updatedAt?: string | number;
  source?: string;
  parentThreadId?: string;
  /** Latest mutable settings, distinct from the policy a turn actually ran with. */
  currentPermissions?: DesktopPermissions;
}

export interface DesktopPermissions {
  sandbox?: string;
  approvalPolicy?: string;
  profile?: string;
  turnId?: string;
}

function desktopPermissions(row: Row, turnId?: string): DesktopPermissions | undefined {
  let policy = row.sandbox_policy;
  if (typeof policy === 'string') {
    try {
      policy = JSON.parse(policy);
    } catch {
      policy = undefined;
    }
  }
  const sandbox = text(object(policy).type);
  const approvalPolicy = text(row.approval_policy ?? row.approval_mode);
  const profile = text(object(row.active_permission_profile).id);
  if (!sandbox && !approvalPolicy && !profile) return;
  return { sandbox, approvalPolicy, profile, turnId };
}
export interface NativeDesktopThreadGoal {
  threadId: string;
  id: string;
  objective: string;
  status: string;
  tokenBudget?: number;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  createdAt?: string | number;
  updatedAt?: string | number;
  source: 'codex-desktop';
  readOnly: true;
}
export interface DesktopSubAgentSpawnEdge {
  parentThreadId: string;
  childThreadId: string;
  agentThreadId: string;
  spawnCallId?: string;
  status?: string;
}
// A narrow runtime interface keeps Node 22 builds independent of node:sqlite typings.
interface SqliteDatabase {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (file: string, options: { readOnly: boolean }) => SqliteDatabase;
}
const require = createRequire(import.meta.url);
function databaseFiles(home: string): string[] {
  try {
    return readdirSync(home)
      .filter((name) => /^state(?:_\d+)?\.(?:sqlite|db)$/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((name) => path.join(home, name));
  } catch {
    return [];
  }
}
function withDesktopDb<T>(home: string, fallback: T, read: (db: SqliteDatabase, tables: Set<string>) => T): T {
  for (const file of databaseFiles(home)) {
    let db: SqliteDatabase | undefined;
    try {
      const sqlite = require('node:sqlite') as SqliteModule;
      db = new sqlite.DatabaseSync(file, { readOnly: true });
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => text(object(r).name))
          .filter((v): v is string => !!v),
      );
      return read(db, tables);
    } catch {
      /* Missing SQLite, unsupported schema, busy/corrupt database: best effort. */
    } finally {
      try {
        db?.close();
      } catch {
        /* Already unavailable. */
      }
    }
  }
  return fallback;
}
function dbRows(db: SqliteDatabase, tables: Set<string>, names: readonly string[]): Row[] {
  const table = names.find((name) => tables.has(name));
  // Names are internal constants, never caller input. Values are filtered without interpolated SQL.
  return table ? db.prepare(`SELECT * FROM "${table}" LIMIT 10000`).all().map(object) : [];
}
function threadRecord(r: Row): DesktopThreadRecord | undefined {
  const id = text(field(r, 'id', 'thread_id', 'threadId'));
  if (!id) return undefined;
  return {
    id,
    title: text(field(r, 'title', 'name')) ?? '',
    cwd: text(r.cwd) ?? '',
    model: text(field(r, 'model', 'model_slug')),
    effort: text(field(r, 'reasoning_effort', 'effort')),
    rolloutPath: text(field(r, 'rollout_path', 'rolloutPath')),
    projectId: text(field(r, 'project_id', 'projectId')),
    archived: r.archived === undefined ? undefined : r.archived === 1 || r.archived === true,
    createdAt: field(r, 'created_at', 'createdAt') as string | number | undefined,
    updatedAt: field(r, 'updated_at', 'updatedAt') as string | number | undefined,
    source: text(r.source),
    parentThreadId: text(field(r, 'parent_thread_id', 'parentThreadId')),
    currentPermissions: desktopPermissions(r),
  };
}
export function readDesktopThreadsFromDb(codexHome = desktopCodexHome()): DesktopThreadRecord[] {
  return withDesktopDb(codexHome, [], (db, tables) =>
    dbRows(db, tables, ['threads'])
      .map(threadRecord)
      .filter((r): r is DesktopThreadRecord => !!r),
  );
}
export function readDesktopThreadRecord(
  threadId: string,
  codexHome = desktopCodexHome(),
): DesktopThreadRecord | undefined {
  return withDesktopDb(codexHome, undefined, (db, tables) => {
    if (!tables.has('threads')) return undefined;
    const columns = new Set(
      db
        .prepare('PRAGMA table_info("threads")')
        .all()
        .map((r) => object(r).name),
    );
    const key = ['id', 'thread_id', 'threadId'].find((c) => columns.has(c));
    if (!key) return undefined;
    return threadRecord(object(db.prepare(`SELECT * FROM "threads" WHERE "${key}" = ? LIMIT 1`).all(threadId)[0]));
  });
}
/** A thread can change settings after a turn or a spawn. Only turn_context
 * describes the policy in force when that turn began. Do not infer it from
 * mutable defaults, or from the parent context copied into a child history. */
export function readLastTurnPermissions(thread: DesktopThreadRecord | undefined): DesktopPermissions | undefined {
  if (!thread?.rolloutPath) return;
  const page = readFileSlice(thread.rolloutPath, { tail: 512 * 1024 });
  const lines = page.text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"turn_context"') && !lines[i].includes('"task_started"')) continue;
    try {
      const row = object(JSON.parse(lines[i]));
      const payload = object(row.payload);
      if (row.type === 'event_msg' && payload.type === 'task_started') return;
      if (row.type !== 'turn_context') continue;
      const id = text(field(payload, 'turn_id', 'turnId'));
      if (!id || (thread.parentThreadId && id === payload.root_turn_id)) return;
      return desktopPermissions(payload, id);
    } catch {
      // The first or last record can be partial.
    }
  }
}
export function readNativeThreadGoal(
  threadId: string,
  codexHome = desktopCodexHome(),
): NativeDesktopThreadGoal | undefined {
  return withDesktopDb(codexHome, undefined, (db, tables) => {
    const row = dbRows(db, tables, ['thread_goals', 'goals'])
      .filter((r) => field(r, 'thread_id', 'threadId') === threadId)
      .sort((a, b) =>
        String(field(b, 'updated_at', 'updatedAt') ?? '').localeCompare(
          String(field(a, 'updated_at', 'updatedAt') ?? ''),
        ),
      )[0];
    if (!row) return undefined;
    const id = text(field(row, 'id', 'goal_id'));
    const objective = text(field(row, 'objective', 'goal'));
    const status = text(row.status);
    if (!id || !objective || !status) return undefined;
    return {
      threadId,
      id,
      objective,
      status,
      tokenBudget: number(field(row, 'token_budget', 'tokenBudget')),
      tokensUsed: number(field(row, 'tokens_used', 'tokensUsed')),
      timeUsedSeconds: number(field(row, 'time_used_seconds', 'timeUsedSeconds')),
      createdAt: field(row, 'created_at', 'createdAt') as string | number | undefined,
      updatedAt: field(row, 'updated_at', 'updatedAt') as string | number | undefined,
      source: 'codex-desktop',
      readOnly: true,
    };
  });
}
/** Bounded recursive graph, deduplicated by child thread (not repeated activity messages). */
export function readSubAgentSpawnEdges(threadId: string, codexHome = desktopCodexHome()): DesktopSubAgentSpawnEdge[] {
  const rows = withDesktopDb(codexHome, [], (db, tables) =>
    dbRows(db, tables, ['subagent_spawn_edges', 'sub_agent_spawn_edges', 'thread_spawn_edges']),
  );
  const all: DesktopSubAgentSpawnEdge[] = [];
  for (const r of rows) {
    const parent = text(field(r, 'parent_thread_id', 'parentThreadId', 'thread_id'));
    const child = text(field(r, 'child_thread_id', 'childThreadId', 'agent_thread_id'));
    if (parent && child)
      all.push({
        parentThreadId: parent,
        childThreadId: child,
        agentThreadId: child,
        spawnCallId: text(field(r, 'spawn_call_id', 'call_id')),
        status: text(r.status),
      });
  }
  const seen = new Set([threadId]);
  const queue = [threadId];
  const out: DesktopSubAgentSpawnEdge[] = [];
  while (queue.length && seen.size < 256) {
    const parent = queue.shift()!;
    const file = rolloutFile(parent, codexHome);
    const children = [...all.filter((edge) => edge.parentThreadId === parent)];
    if (file)
      for (const child of subAgentThreadIds(readFileSlice(file, { head: 8 * 1024 * 1024 }).text)) {
        children.push({ parentThreadId: parent, childThreadId: child, agentThreadId: child });
      }
    for (const edge of children) {
      if (seen.has(edge.childThreadId) || seen.size >= 256) continue;
      seen.add(edge.childThreadId);
      out.push(edge);
      queue.push(edge.childThreadId);
    }
  }
  return out;
}
function rolloutFile(threadId: string, home: string): string | undefined {
  return (
    readDesktopThreadRecord(threadId, home)?.rolloutPath ?? findCodexRollout(threadId, path.join(home, 'sessions'))
  );
}
function usageTotals(payload: Row): CodexTokenTotals | undefined {
  const info = object(payload.info);
  const totals = object(
    field(info, 'total_token_usage', 'totalTokenUsage') ?? field(payload, 'total_token_usage', 'totalTokenUsage'),
  );
  if (Object.keys(totals).length === 0) return undefined;
  // Codex output_tokens already includes reasoning_output_tokens. Never sum it twice.
  return {
    input: number(field(totals, 'input_tokens', 'inputTokens')) ?? 0,
    cached: number(field(totals, 'cached_input_tokens', 'cachedInputTokens')) ?? 0,
    output: number(field(totals, 'output_tokens', 'outputTokens')) ?? 0,
  };
}
export interface DesktopRolloutEvent {
  type: string;
  time: string;
  turnId?: string;
  payload: Record<string, unknown>;
  historical?: boolean;
}

export interface DesktopDelegation {
  tool: 'create_thread' | 'send_message_to_thread';
  sourceThreadId: string;
  promptHash: string;
}

/** A Desktop delegation is a native tool output, never an XML block in arbitrary message text. */
export function delegationEcho(item: Row): DesktopDelegation | undefined {
  if (
    (item.type !== 'functionCallOutput' && item.type !== 'function_call_output') ||
    item.namespace !== 'codex_app' ||
    (item.name !== 'create_thread' && item.name !== 'send_message_to_thread') ||
    item.truncated
  )
    return;
  const output = object(item.output);
  if (output.truncated) return;
  const body = text(item.output) ?? text(output.text);
  if (!body) return;
  const envelope =
    /^<codex_delegation>\s*<source_thread_id>([^<]+)<\/source_thread_id>\s*(?:<source_orbit_id>[^<]*<\/source_orbit_id>\s*)?<input>([^<]*)<\/input>\s*<\/codex_delegation>$/.exec(
      body.trim(),
    );
  if (!envelope || !envelope[1].trim()) return;
  // Decode exactly one level of the native text encoding, preserving prompt whitespace.
  const prompt = envelope[2].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  return {
    tool: item.name,
    sourceThreadId: envelope[1].trim(),
    promptHash: createHash('sha256').update(prompt).digest('hex'),
  };
}

export interface DesktopTurnEvidence {
  permissions?: DesktopPermissions;
  delegation?: DesktopDelegation | null;
}

export interface DesktopRolloutSnapshot {
  threadId: string;
  rolloutPath?: string;
  rolloutOffset: number;
  model?: string;
  effort?: string;
  cwd?: string;
  contextWindow?: number;
  currentTurnId?: string;
  lastTurnId?: string;
  lastTurnPermissions?: DesktopPermissions;
  lastMessage?: string;
  totals: CodexTokenTotals;
  subAgentTotals: CodexTokenTotals;
  subAgents: Array<{ threadId: string; model?: string; totals: CodexTokenTotals }>;
  history: DesktopRolloutEvent[];
  goal?: NativeDesktopThreadGoal;
}
export interface CodexDesktopRolloutTailerOptions {
  codexHome?: string;
  pollMs?: number;
  file?: string;
  watch?: boolean;
  historyLimit?: number;
}
/** A byte-offset tail, with decoder state retained across torn lines and UTF-8 writes. */
export class CodexDesktopRolloutTailer extends EventEmitter {
  private readonly evidence = new Map<string, DesktopTurnEvidence>();
  private readonly home: string;
  private decoder = new StringDecoder('utf8');
  private pending = '';
  private pendingHistorical = false;
  private prefix = Buffer.alloc(0);
  private readonly seenLines = new Set<string>();
  private identity?: string;
  private seeded = false;
  private running = false;
  private timer?: ReturnType<typeof setInterval>;
  private watcher?: FSWatcher;
  private readonly state: DesktopRolloutSnapshot;
  constructor(
    readonly threadId: string,
    private readonly opts: CodexDesktopRolloutTailerOptions = {},
  ) {
    super();
    this.home = opts.codexHome ?? desktopCodexHome();
    this.state = {
      threadId,
      rolloutPath: opts.file,
      rolloutOffset: 0,
      totals: { input: 0, cached: 0, output: 0 },
      subAgentTotals: { input: 0, cached: 0, output: 0 },
      subAgents: [],
      history: [],
    };
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    this.poll();
    this.timer = setInterval(() => this.poll(), Math.max(100, this.opts.pollMs ?? 1000));
    this.timer.unref();
    this.installWatcher();
  }
  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
  }
  private installWatcher(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.opts.watch === false || !this.state.rolloutPath || !this.running) return;
    try {
      this.watcher = watch(this.state.rolloutPath, { persistent: false }, () => this.poll());
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      /* Polling remains the fallback. */
    }
  }
  poll(): void {
    const file = this.opts.file ?? rolloutFile(this.threadId, this.home);
    if (!file) return;
    let fd: number | undefined;
    try {
      fd = openSync(file, 'r');
      const stat = fstatSync(fd);
      const identity = `${file}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
      const prefix = Buffer.alloc(Math.min(256, stat.size));
      if (prefix.length) readSync(fd, prefix, 0, prefix.length, 0);
      const commonLength = Math.min(this.prefix.length, prefix.length);
      // Detect truncate-and-regrow between polls even when the inode and final size are unchanged.
      const rewritten = !prefix.subarray(0, commonLength).equals(this.prefix.subarray(0, commonLength));
      const changed = identity !== this.identity || stat.size < this.state.rolloutOffset || rewritten;
      this.prefix = prefix;
      if (changed) {
        this.evidence.clear();
        this.state.lastTurnPermissions = undefined;
        this.state.currentTurnId = undefined;
        this.identity = identity;
        this.state.rolloutPath = file;
        this.state.rolloutOffset = 0;
        this.decoder = new StringDecoder('utf8');
        this.pending = '';
        this.pendingHistorical = false;
        this.installWatcher();
      }
      const historical = !this.seeded;
      // Bound a single poll to 8 MiB; later polls continue from this exact byte offset.
      const remaining = Math.min(8 * 1024 * 1024, stat.size - this.state.rolloutOffset);
      if (remaining > 0) {
        const buf = Buffer.alloc(remaining);
        const bytes = readSync(fd, buf, 0, remaining, this.state.rolloutOffset);
        this.state.rolloutOffset += bytes;
        let lineHistorical = this.pending.length ? this.pendingHistorical : historical;
        this.pending += this.decoder.write(buf.subarray(0, bytes));
        let end: number;
        while ((end = this.pending.indexOf('\n')) >= 0) {
          const line = this.pending.slice(0, end);
          this.pending = this.pending.slice(end + 1);
          this.consume(line, lineHistorical);
          lineHistorical = historical;
        }
        this.pendingHistorical = lineHistorical;
        if (this.pending.length > 8 * 1024 * 1024) {
          this.pending = '';
          this.decoder = new StringDecoder('utf8');
        }
      }
      // Keep every byte of the initial seed historical, even when it spans several polls.
      if (this.state.rolloutOffset >= stat.size) this.seeded = true;
    } catch {
      /* A file may be absent briefly during a rotation. */
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    this.refreshRelatedState();
  }
  snapshot(includeHistory = true): DesktopRolloutSnapshot {
    return structuredClone(includeHistory ? this.state : { ...this.state, history: [] });
  }
  /** Full local echoes survive read_thread's item clipping and a late observer attach. */
  turnEvidence(turnId: string): DesktopTurnEvidence | undefined {
    return structuredClone(this.evidence.get(turnId));
  }
  private publish(type: string, time: string, payload: Row, historical: boolean, turnId?: string): void {
    const event: DesktopRolloutEvent = {
      type,
      time,
      turnId: turnId ?? this.state.currentTurnId,
      payload,
      ...(historical ? { historical: true } : {}),
    };
    this.state.history.push(event);
    const limit = Math.max(0, this.opts.historyLimit ?? 200);
    if (this.state.history.length > limit) this.state.history.splice(0, this.state.history.length - limit);
    // Historical completion must never complete a newly accepted delivery.
    if (!historical) this.emit('event', event);
  }
  private consume(line: string, historical: boolean): void {
    let entry: Row;
    try {
      entry = object(JSON.parse(line));
    } catch {
      return;
    }
    const fingerprint = createHash('sha256').update(line).digest('hex');
    if (this.seenLines.has(fingerprint)) return;
    this.seenLines.add(fingerprint);
    if (this.seenLines.size > 4096) this.seenLines.delete(this.seenLines.values().next().value!);
    const payload = object(entry.payload);
    const time = text(entry.timestamp) ?? new Date().toISOString();
    if (entry.type === 'session_meta') {
      this.state.cwd = text(payload.cwd) ?? this.state.cwd;
      return;
    }
    if (entry.type === 'turn_context') {
      this.state.cwd = text(payload.cwd) ?? this.state.cwd;
      this.state.model = text(payload.model) ?? this.state.model;
      this.state.effort = text(field(payload, 'effort', 'reasoning_effort')) ?? this.state.effort;
      this.state.currentTurnId = text(field(payload, 'turn_id', 'turnId')) ?? this.state.currentTurnId;
      const id = this.state.currentTurnId;
      if (id) {
        const permissions = desktopPermissions(payload, id);
        this.state.lastTurnPermissions = permissions;
        this.evidence.set(id, { ...this.evidence.get(id), permissions });
        if (this.evidence.size > 128) this.evidence.delete(this.evidence.keys().next().value!);
      }
      return;
    }
    if (entry.type === 'event_msg') {
      const type = text(payload.type);
      if (!type) return;
      const turnId = text(field(payload, 'turn_id', 'turnId'));
      if (type === 'task_started') {
        this.state.currentTurnId = turnId ?? this.state.currentTurnId;
        this.state.contextWindow =
          number(field(payload, 'model_context_window', 'context_window')) ?? this.state.contextWindow;
      }
      if (type === 'token_count') {
        this.state.totals = usageTotals(payload) ?? this.state.totals;
        this.state.contextWindow =
          number(field(object(payload.info), 'model_context_window', 'context_window')) ?? this.state.contextWindow;
      }
      if (type === 'agent_message')
        this.state.lastMessage = text(field(payload, 'message', 'text')) ?? this.state.lastMessage;
      const normalized =
        (
          {
            task_complete: 'task_complete',
            task_completed: 'task_complete',
            turn_complete: 'task_complete',
            context_compacted: 'compacted',
            thread_goal_updated: 'thread_goal_updated',
            goal_updated: 'thread_goal_updated',
          } as Record<string, string>
        )[type] ?? type;
      if (
        [
          'task_started',
          'user_message',
          'agent_message',
          'token_count',
          'tool_call',
          'tool_result',
          'subagent_activity',
          'task_complete',
          'turn_aborted',
          'compacted',
          'thread_goal_updated',
        ].includes(normalized)
      ) {
        this.publish(normalized, time, payload, historical, turnId);
      }
      if (normalized === 'task_complete' || normalized === 'turn_aborted') {
        this.state.lastTurnId = turnId ?? this.state.currentTurnId;
        this.state.currentTurnId = undefined;
      }
      return;
    }
    if (entry.type === 'compacted') {
      this.publish('compacted', time, payload, historical);
      return;
    }
    if (entry.type !== 'response_item') return;
    const type = text(payload.type) ?? '';
    if (type === 'function_call_output' && this.state.currentTurnId) {
      const entry = this.evidence.get(this.state.currentTurnId);
      const echo = delegationEcho(payload);
      if (entry && echo) entry.delegation = entry.delegation === undefined ? echo : null;
    }
    if (['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call'].includes(type))
      this.publish('tool_call', time, payload, historical);
    else if (['function_call_output', 'custom_tool_call_output'].includes(type))
      this.publish('tool_result', time, payload, historical);
    else if (['sub_agent_activity', 'subagent_activity', 'SubAgentActivity'].includes(type))
      this.publish('subagent_activity', time, payload, historical);
    else if (type === 'message') {
      const content = Array.isArray(payload.content)
        ? payload.content.map((p) => text(object(p).text) ?? '').join('')
        : (text(payload.content) ?? '');
      if (payload.role === 'assistant') {
        this.state.lastMessage = content;
        this.publish('agent_message', time, { ...payload, message: content }, historical);
      } else if (payload.role === 'user')
        this.publish('user_message', time, { ...payload, message: content }, historical);
    }
  }
  private refreshRelatedState(): void {
    const agents: DesktopRolloutSnapshot['subAgents'] = [];
    for (const edge of readSubAgentSpawnEdges(this.threadId, this.home)) {
      const file = rolloutFile(edge.childThreadId, this.home);
      if (!file) continue;
      let totals: CodexTokenTotals | undefined;
      let model: string | undefined;
      for (const line of readFileSlice(file, { tail: 256 * 1024 }).text.split('\n')) {
        try {
          const entry = object(JSON.parse(line));
          const payload = object(entry.payload);
          if (entry.type === 'turn_context') model = text(payload.model) ?? model;
          if (entry.type === 'event_msg' && payload.type === 'token_count') totals = usageTotals(payload) ?? totals;
        } catch {
          /* Partial line. */
        }
      }
      if (totals) agents.push({ threadId: edge.childThreadId, model, totals });
    }
    this.state.subAgents = agents;
    this.state.subAgentTotals = agents.reduce(
      (sum, agent) => ({
        input: sum.input + agent.totals.input,
        cached: sum.cached + agent.totals.cached,
        output: sum.output + agent.totals.output,
      }),
      { input: 0, cached: 0, output: 0 },
    );
    this.state.goal = readNativeThreadGoal(this.threadId, this.home);
  }
}

export interface DesktopModel {
  id: string;
  displayName?: string;
  description?: string;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort?: string;
  contextWindow?: number;
  source: 'desktop-tools' | 'model-catalog' | 'models-cache';
}
function modelRecord(value: unknown, source: DesktopModel['source']): DesktopModel | undefined {
  if (typeof value === 'string')
    return /^[\w][\w./:+-]*$/.test(value) ? { id: value, supportedReasoningEfforts: [], source } : undefined;
  const row = object(value);
  const id = text(field(row, 'id', 'slug', 'model', 'modelId'));
  if (!id || row.visibility === 'hide' || row.visibility === 'hidden') return undefined;
  const efforts = field(
    row,
    'supportedReasoningEfforts',
    'supported_reasoning_efforts',
    'supported_reasoning_levels',
    'reasoningEfforts',
    'reasoning_efforts',
  );
  return {
    id,
    displayName: text(field(row, 'displayName', 'display_name', 'name')),
    description: text(row.description),
    supportedReasoningEfforts: Array.isArray(efforts)
      ? efforts
          .map((e) =>
            typeof e === 'string' ? e : text(field(object(e), 'reasoningEffort', 'reasoning_effort', 'effort', 'id')),
          )
          .filter((s): s is string => !!s)
      : [],
    defaultReasoningEffort: text(
      field(row, 'defaultReasoningEffort', 'default_reasoning_effort', 'default_reasoning_level'),
    ),
    contextWindow: number(field(row, 'contextWindow', 'context_window', 'model_context_window')),
    source,
  };
}
/** Read model enums/catalog data or an explicit available-models section, never a fixed model list. */
function desktopModelSchema(tools: unknown) {
  const found = new Map<string, DesktopModel>();
  const thinking = new Set<string>();
  const add = (v: unknown): void => {
    const m = modelRecord(v, 'desktop-tools');
    if (m) found.set(m.id, { ...found.get(m.id), ...m });
  };
  const visit = (v: unknown, depth: number): void => {
    if (depth > 8 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    const row = object(v);
    const allowed = object(row.thinking).enum;
    if (Array.isArray(allowed)) for (const effort of allowed) if (typeof effort === 'string') thinking.add(effort);
    for (const [key, child] of Object.entries(row)) {
      if (['models', 'availableModels', 'available_models'].includes(key) && Array.isArray(child)) child.forEach(add);
      else if (['model', 'modelId', 'model_id'].includes(key) && Array.isArray(object(child).enum))
        (object(child).enum as unknown[]).forEach(add);
      else visit(child, depth + 1);
    }
    const description = text(row.description);
    if (!description) return;
    const hostSection =
      /(?:models\s+and\s+supported\s+reasoning\s+efforts\s+on\s+the\s+calling\s+host\s*:|this host supports)\s*([^\n]+)/i.exec(
        description,
      )?.[1];
    if (hostSection) {
      // The native tool schema embeds a catalog in prose. Commas in each model's
      // description/efforts are not model separators; walk balanced parentheses.
      const entry = /(?:^|,)\s*[`'"]?([a-z\d][\w./:+-]*)[`'"]?\s*\(/gi;
      let match: RegExpExecArray | null;
      while ((match = entry.exec(hostSection))) {
        let end = entry.lastIndex;
        let depth = 1;
        for (; end < hostSection.length && depth; end++) {
          if (hostSection[end] === '(') depth++;
          else if (hostSection[end] === ')') depth--;
        }
        if (depth) break;
        const body = hostSection.slice(entry.lastIndex, end - 1);
        const marker = /(?:;\s*supported\s+reasoning\s+efforts\s*:|,\s*efforts\b)\s*/i.exec(body);
        if (marker) {
          const efforts = body
            .slice(marker.index + marker[0].length)
            .split(/[,/|\s]+/)
            .filter((e) => /^[a-z][a-z\d_-]*$/i.test(e));
          add({ id: match[1], description: body.slice(0, marker.index).trim(), supportedReasoningEfforts: efforts });
        }
        entry.lastIndex = end;
      }
      return;
    }
    const section = /(?:available|supported)\s+models?\s*:\s*([^\n]+(?:\n\s*[-*][^\n]+)*)/i.exec(description)?.[1];
    if (!section) return;
    for (const m of section.matchAll(
      /(?:^|[,;\n]|\s[-*]\s)\s*[`'"]?([a-z\d][\w./:+-]*)(?:[`'"])?(?:\s*\(([^)]+)\))?/gi,
    )) {
      const efforts =
        m[2] && /^\s*[\w-]+(?:\s*[,/|]\s*[\w-]+)*\s*$/.test(m[2]) ? m[2].split(/[,/|\s]+/).filter(Boolean) : [];
      add({ id: m[1], supportedReasoningEfforts: efforts });
    }
  };
  visit(tools, 0);
  // Descriptions may list session modes that are not valid thinking arguments.
  const supported = (values: string[]) => (thinking.size ? values.filter((value) => thinking.has(value)) : values);
  return { models: [...found.values()], supported };
}
export function parseDesktopModelsFromTools(tools: unknown): DesktopModel[] {
  const { models, supported } = desktopModelSchema(tools);
  return models.map((model) => ({ ...model, supportedReasoningEfforts: supported(model.supportedReasoningEfforts) }));
}
function jsonFile(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}
export function loadDesktopModelCatalog(tools?: unknown, codexHome = desktopCodexHome()): DesktopModel[] {
  const readCatalog = (file: string, source: DesktopModel['source']) => {
    const data = jsonFile(file);
    const rows = Array.isArray(data) ? data : object(data).models;
    return (Array.isArray(rows) ? rows : [])
      .map((row) => modelRecord(row, source))
      .filter((m): m is DesktopModel => !!m);
  };
  const config = metadataToml(path.join(codexHome, 'config.toml'));
  const root = config[0]?.values;
  const profile = config.find(
    (section) => section.keys.length === 2 && section.keys[0] === 'profiles' && section.keys[1] === root?.profile,
  );
  const custom = text(profile?.values.model_catalog_json) ?? text(root?.model_catalog_json);
  const configured = custom ? readCatalog(path.resolve(codexHome, custom), 'model-catalog') : [];
  const cache = configured.length ? configured : readCatalog(path.join(codexHome, 'models_cache.json'), 'models-cache');
  const { models: live, supported } = desktopModelSchema(tools);
  if (!live.length)
    return cache.map((m) => ({ ...m, supportedReasoningEfforts: supported(m.supportedReasoningEfforts) }));
  // Live availability wins: absent cached models are not offered as currently available.
  return live.map((m) => {
    const old = cache.find((c) => c.id === m.id);
    return {
      ...old,
      ...m,
      displayName: m.displayName ?? old?.displayName,
      description: m.description ?? old?.description,
      supportedReasoningEfforts: supported(
        m.supportedReasoningEfforts.length ? m.supportedReasoningEfforts : (old?.supportedReasoningEfforts ?? []),
      ),
      defaultReasoningEffort: m.defaultReasoningEffort ?? old?.defaultReasoningEffort,
      contextWindow: m.contextWindow ?? old?.contextWindow,
    };
  });
}

// Metadata-only TOML reader: quoted/dotted table keys, scalars and array tables.
// It deliberately does not evaluate values, interpolate env vars, or execute config.
interface TomlSection {
  keys: string[];
  values: Row;
}
function tomlKeys(value: string): string[] {
  return (value.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^.\s]+/g) ?? []).map((k) => {
    if (k.startsWith('"')) {
      try {
        return JSON.parse(k) as string;
      } catch {
        return k.slice(1, -1);
      }
    }
    return k.startsWith("'") ? k.slice(1, -1) : k;
  });
}
function tomlScalar(raw: string): unknown {
  if (raw.startsWith('"')) {
    const m = /^"(?:[^"\\]|\\.)*"/.exec(raw);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        return undefined;
      }
    }
  }
  if (raw.startsWith("'")) return /^'([^']*)'/.exec(raw)?.[1];
  if (/^(true|false)(?:\s|#|$)/.test(raw)) return raw.startsWith('true');
  if (/^\d+(?:\s|#|$)/.test(raw)) return Number.parseInt(raw, 10);
  // Inline env/header tables are represented by their key names only.
  if (raw.startsWith('{'))
    return Object.fromEntries(
      [...raw.matchAll(/(?:^\{|,)\s*("(?:[^"\\]|\\.)*"|'[^']*'|[\w-]+)\s*=/g)].map((m) => [tomlKeys(m[1])[0], true]),
    );
  return undefined;
}
function metadataToml(file: string): TomlSection[] {
  let contents: string;
  try {
    contents = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const result: TomlSection[] = [{ keys: [], values: {} }];
  let section = result[0];
  for (const line of contents.split(/\r?\n/)) {
    const header = /^\s*\[\[?(.+?)\]\]?\s*(?:#.*)?$/.exec(line);
    if (header) {
      section = { keys: tomlKeys(header[1]), values: {} };
      result.push(section);
      continue;
    }
    const pair = /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[\w.-]+))\s*=\s*(.*)$/.exec(line);
    if (pair) section.values[tomlKeys(pair[1]).join('.')] = tomlScalar(pair[2]);
  }
  return result;
}
export interface DesktopSkill {
  name: string;
  description?: string;
  path: string;
  enabled?: boolean;
  source: 'user' | 'project';
}
function skillDirectories(root: string, depth = 0): string[] {
  if (depth > 4) return [];
  try {
    if (existsSync(path.join(root, 'SKILL.md'))) return [root];
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .flatMap((e) => skillDirectories(path.join(root, e.name), depth + 1))
      .slice(0, 1000);
  } catch {
    return [];
  }
}
export function listDesktopSkills(cwd?: string, home?: string): DesktopSkill[] {
  const codexHome = home ?? desktopCodexHome();
  const sections = [
    ...metadataToml(path.join(codexHome, 'config.toml')),
    ...(cwd ? metadataToml(path.join(cwd, '.codex', 'config.toml')) : []),
  ].reverse();
  const roots: Array<{ root: string; source: DesktopSkill['source'] }> = [
    { root: path.join(codexHome, 'skills'), source: 'user' },
  ];
  // An explicit home is an isolation boundary (also used by fixture tests).
  if (home === undefined) roots.push({ root: path.join(homedir(), '.agents', 'skills'), source: 'user' });
  if (cwd)
    roots.push(
      { root: path.join(cwd, '.agents', 'skills'), source: 'project' },
      { root: path.join(cwd, '.codex', 'skills'), source: 'project' },
    );
  const seen = new Set<string>();
  const skills: DesktopSkill[] = [];
  for (const { root, source } of roots)
    for (const dir of skillDirectories(root)) {
      const canonical = canonicalizeDesktopPath(dir);
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      let contents: string;
      try {
        contents = readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
      } catch {
        continue;
      }
      const frontmatter = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(contents)?.[1] ?? '';
      const meta = (key: string): string | undefined =>
        new RegExp(`^${key}:\\s*["']?(.+?)["']?\\s*$`, 'm').exec(frontmatter)?.[1];
      const config = sections.find(
        (s) =>
          s.keys[0] === 'skills' &&
          typeof s.values.path === 'string' &&
          canonicalizeDesktopPath(
            path.basename(s.values.path).toLowerCase() === 'skill.md' ? path.dirname(s.values.path) : s.values.path,
          ) === canonical,
      );
      skills.push({
        name: meta('name') ?? path.basename(dir),
        description: meta('description'),
        path: path.join(dir, 'SKILL.md'),
        enabled: config?.values.enabled as boolean | undefined,
        source,
      });
    }
  return skills;
}
export interface DesktopPlugin {
  id: string;
  name?: string;
  path?: string;
  installed: boolean;
  enabled?: boolean;
  source: 'installed-cache' | 'config';
}
export function listDesktopPlugins(home = desktopCodexHome()): DesktopPlugin[] {
  const plugins = new Map<string, DesktopPlugin>();
  const install = object(jsonFile(path.join(home, 'plugins', 'installed_plugins.json')));
  for (const [id, entries] of Object.entries(object(install.plugins))) {
    const entry = object(Array.isArray(entries) ? entries[0] : entries);
    plugins.set(id, {
      id,
      name: text(entry.name),
      path: text(field(entry, 'installPath', 'install_path', 'path')),
      installed: true,
      source: 'installed-cache',
    });
  }
  // Cache directories are installations, not proof a plugin is enabled.
  const scan = (dir: string, depth: number): void => {
    if (depth > 5) return;
    for (const manifest of ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json', 'plugin.json']) {
      const data = object(jsonFile(path.join(dir, manifest)));
      const name = text(data.name);
      if (name) {
        if (![...plugins.values()].some((p) => p.path === dir))
          plugins.set(name, { id: name, name, path: dir, installed: true, source: 'installed-cache' });
        return;
      }
    }
    try {
      for (const e of readdirSync(dir, { withFileTypes: true }))
        if (e.isDirectory() && !e.isSymbolicLink()) scan(path.join(dir, e.name), depth + 1);
    } catch {
      /* Missing cache. */
    }
  };
  scan(path.join(home, 'plugins', 'cache'), 0);
  for (const section of metadataToml(path.join(home, 'config.toml'))) {
    if (section.keys[0] !== 'plugins' || !section.keys[1] || section.keys.length !== 2) continue;
    const id = section.keys[1];
    const prior = plugins.get(id);
    plugins.set(id, {
      ...prior,
      id,
      installed: prior?.installed ?? false,
      enabled: typeof section.values.enabled === 'boolean' ? section.values.enabled : prior?.enabled,
      source: prior?.source ?? 'config',
    });
  }
  return [...plugins.values()];
}
export interface DesktopMcpConfig {
  name: string;
  enabled: boolean;
  transport: 'stdio' | 'http' | 'unknown';
  command?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  source: 'user' | 'project';
  runtimeStatus: 'unknown';
}
function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
export function listDesktopMcpConfig(cwd?: string, home = desktopCodexHome()): DesktopMcpConfig[] {
  const servers = new Map<string, DesktopMcpConfig>();
  const configs: Array<{ file: string; source: DesktopMcpConfig['source'] }> = [
    { file: path.join(home, 'config.toml'), source: 'user' },
  ];
  if (cwd) configs.push({ file: path.join(cwd, '.codex', 'config.toml'), source: 'project' });
  for (const { file, source } of configs) {
    const sections = metadataToml(file);
    for (const s of sections.filter((s) => s.keys[0] === 'mcp_servers' && s.keys.length === 2)) {
      const name = s.keys[1];
      const v = s.values;
      const prior = servers.get(name);
      const keys = (names: string[]): string[] => [
        ...new Set(
          names.flatMap((n) => [
            ...Object.keys(object(v[n])),
            ...sections
              .filter((s) => s.keys[0] === 'mcp_servers' && s.keys[1] === name && s.keys[2] === n)
              .flatMap((s) => Object.keys(s.values)),
          ]),
        ),
      ];
      servers.set(name, {
        name,
        enabled: typeof v.enabled === 'boolean' ? v.enabled : (prior?.enabled ?? true),
        transport:
          typeof v.url === 'string'
            ? 'http'
            : typeof v.command === 'string'
              ? 'stdio'
              : (prior?.transport ?? 'unknown'),
        command: typeof v.command === 'string' ? v.command : prior?.command,
        url: safeUrl(v.url) ?? prior?.url,
        envKeys: keys(['env']),
        headerKeys: keys(['http_headers', 'env_http_headers']),
        source,
        runtimeStatus: 'unknown',
      });
    }
  }
  return [...servers.values()];
}

export function formatDesktopFileReferencePrompt(
  prompt: string,
  opts: { filePaths?: readonly string[]; imagePaths?: readonly string[] } = {},
): string {
  const refs: string[] = [];
  for (const [kind, paths] of [
    ['File', opts.filePaths],
    ['Image', opts.imagePaths],
  ] as const)
    for (const file of paths ?? []) {
      if (!path.isAbsolute(stripWinExtendedPrefix(file)))
        throw new Error(`${kind} reference must be an absolute existing file`);
      try {
        if (!statSync(file).isFile()) throw new Error('Not a file');
      } catch {
        throw new Error(`${kind} reference must be an absolute existing file`);
      }
      refs.push(`${kind}: ${JSON.stringify(file)}`);
    }
  return refs.length
    ? `${prompt}\n\n[Local file references — prompt text only; not native file attachments or native image payloads.]\n${refs.join('\n')}`
    : prompt;
}

export interface DesktopDeliveryReceipt {
  nativeTool?: DesktopDelegation['tool'];
  sourceThreadId?: string;
  deliveryId: string;
  requestId?: string;
  threadId?: string;
  sessionName?: string;
  promptHash?: string;
  previousTurnId?: string;
  afterCursor?: string;
  rolloutPath?: string;
  rolloutOffset?: number;
  turnId?: string;
  createdAt: string;
  updatedAt?: string;
  deliveryStatus: 'prepared' | 'accepted' | 'unconfirmed' | 'failed' | 'pending_creation';
  state?: 'prepared' | 'dispatched' | 'submitted' | 'running' | 'completed' | 'failed' | 'unconfirmed' | 'timed-out';
  preSendTurnIds?: string[];
  baselineTurnIds?: string[];
  model?: string;
  clientThreadId?: string;
  deliveryMode?: 'follow-up-message';
}
/** Backwards-compatible short name for session-layer receipt specializations. */
export type DesktopReceipt = DesktopDeliveryReceipt;
const RECEIPT_FIELDS = [
  'nativeTool',
  'sourceThreadId',
  'deliveryId',
  'requestId',
  'threadId',
  'sessionName',
  'promptHash',
  'previousTurnId',
  'afterCursor',
  'rolloutPath',
  'rolloutOffset',
  'turnId',
  'createdAt',
  'updatedAt',
  'deliveryStatus',
  'state',
  'model',
  'clientThreadId',
  'deliveryMode',
] as const;
function receipt(value: unknown): DesktopDeliveryReceipt | undefined {
  const row = object(value);
  if (
    !text(row.deliveryId) ||
    !text(row.createdAt) ||
    !['prepared', 'accepted', 'unconfirmed', 'failed', 'pending_creation'].includes(String(row.deliveryStatus))
  )
    return undefined;
  // Explicit metadata allowlist: no prompt, tool args, headers, credentials or raw error bodies.
  const safe = Object.fromEntries(
    RECEIPT_FIELDS.filter(
      (k) => typeof row[k] === 'string' || (k === 'rolloutOffset' && typeof row[k] === 'number'),
    ).map((k) => [k, row[k]]),
  ) as unknown as DesktopDeliveryReceipt;
  for (const key of ['preSendTurnIds', 'baselineTurnIds'] as const) {
    if (Array.isArray(row[key]))
      safe[key] = (row[key] as unknown[]).filter((v): v is string => typeof v === 'string').slice(0, 1000);
  }
  return safe;
}
export class DesktopReceiptStore {
  readonly file: string;
  constructor(file?: string) {
    this.file =
      file ??
      path.join(
        process.env.CLAWO_CODEX_DESKTOP_STATE_DIR || path.join(homedir(), '.claw-orchestrator'),
        'codex-desktop-receipts.json',
      );
  }
  list(): DesktopDeliveryReceipt[] {
    let contents: string;
    try {
      contents = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error('Desktop delivery receipt store cannot be read');
    }
    let data: unknown;
    try {
      data = JSON.parse(contents);
    } catch {
      throw new Error('Desktop delivery receipt store is invalid');
    }
    const rows = Array.isArray(data) ? data : object(data).receipts;
    if (!Array.isArray(rows)) throw new Error('Desktop delivery receipt store is invalid');
    const safe = rows.map(receipt);
    // Never erase a damaged receipt and silently permit its request to be submitted again.
    if (safe.some((r) => !r)) throw new Error('Desktop delivery receipt store is invalid');
    return safe as DesktopDeliveryReceipt[];
  }
  get(id: string): DesktopDeliveryReceipt | undefined {
    return this.list().find((r) => r.deliveryId === id);
  }
  findRequest(id: string): DesktopDeliveryReceipt | undefined {
    return this.list().find((r) => r.requestId === id);
  }
  put(value: DesktopDeliveryReceipt): DesktopDeliveryReceipt {
    const safe = receipt(value);
    if (!safe) throw new Error('Invalid desktop delivery receipt metadata');
    return this.update((rows) => {
      const index = rows.findIndex((r) => r.deliveryId === safe.deliveryId);
      if (index >= 0) rows[index] = { ...rows[index], ...safe };
      else rows.push(safe);
      return rows[index >= 0 ? index : rows.length - 1];
    });
  }
  patch(id: string, changes: Partial<DesktopDeliveryReceipt>): DesktopDeliveryReceipt | undefined {
    return this.update((rows) => {
      const index = rows.findIndex((r) => r.deliveryId === id);
      if (index < 0) return undefined;
      const safe = receipt({ ...rows[index], ...changes, deliveryId: id });
      if (!safe) throw new Error('Invalid desktop delivery receipt metadata');
      rows[index] = safe;
      return safe;
    });
  }
  private update<T>(mutate: (rows: DesktopDeliveryReceipt[]) => T): T {
    const result = withFileLock(
      `${this.file}.lock`,
      () => {
        const rows = this.list();
        const value = mutate(rows);
        mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
        try {
          writeFileSync(tmp, JSON.stringify({ version: 1, receipts: rows }), { mode: 0o600, flush: true });
          renameSync(tmp, this.file);
        } finally {
          rmSync(tmp, { force: true });
        }
        return value;
      },
      { createParent: true },
    );
    if (!result.ok) throw new Error('Desktop delivery receipt store is busy');
    return result.value;
  }
}

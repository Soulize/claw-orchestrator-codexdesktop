/** Read-only projections of locally saved conversations. File names never come from HTTP. */
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { desktopCodexHome, stripWinExtendedPrefix } from '../codex-desktop-state.js';
import { parseAgyTranscript } from '../agy-transcripts.js';
import { sanitizeSecrets } from '../sanitize.js';

export type Row = Record<string, unknown>;
export const obj = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {});
export const str = (v: unknown) => (typeof v === 'string' ? v : '');
export const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
export const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.map(obj) : []);
export function when(v: unknown) {
  const n = typeof v === 'number' ? (v < 1e11 ? v * 1000 : v) : Date.parse(str(v));
  return n > 0 && Number.isFinite(n) ? n : undefined;
}
export function clean(v: unknown, limit = 32000) {
  const text = str(v);
  return (
    sanitizeSecrets(text.slice(0, limit))
      .replace(/([?&](?:token|access_token|api_key)=)[^&\s]+/gi, '$1***')
      .replace(/(["']?(?:password|secret|access_token|authorization)["']?\s*[:=]\s*["']?)[^"'\s,]+/gi, '$1***') +
    (text.length > limit ? '…' : '')
  );
}
export function title(v: unknown) {
  return clean(v, 12000)
    .replace(/^[\s\S]*?# My request for Codex:\s*/i, '')
    .replace(
      /<(?:environment_context|system-reminder|in-app-browser-context)>[\s\S]*?<\/(?:environment_context|system-reminder|in-app-browser-context)>/gi,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}
export type State = 'active' | 'waiting' | 'idle' | 'error' | 'done' | 'history' | 'paused';
export function state(v: unknown): State {
  const s = str(v)
    .toLowerCase()
    .replace(/^cascade_run_status_/, '');
  if (['active', 'running', 'working', 'busy', 'inprogress', 'in_progress', 'executing', 'streaming'].includes(s))
    return 'active';
  if (/waiting|pending|needs.?input|blocked|approval|queued/.test(s)) return 'waiting';
  if (/error|failed|crashed|failure/.test(s)) return 'error';
  if (/pause|interrupt|cancel|stopped/.test(s)) return 'paused';
  if (/completed|succeeded|finished|done|success|verified/.test(s)) return 'done';
  return s === 'idle' ? 'idle' : 'history';
}
export interface Activity {
  kind: 'user' | 'assistant' | 'tool' | 'result' | 'error' | 'notice' | 'earlier';
  text: string;
  at?: number;
  label?: string;
  id?: string;
  status?: string;
  duration?: number;
}
export interface Entry {
  key: string;
  engine: string;
  name: string;
  cwd: string;
  updated: number;
  state: State;
  nativeId?: string;
  managed?: string;
  saved?: string;
  source: 'desktop' | 'local' | 'managed' | 'saved' | 'workflow' | 'ledger';
  parent?: string;
  relation?: string;
  model?: string;
  effort?: string;
  /** Explicit Clawo defaults for future Desktop sends, separate from observed settings. */
  sendModel?: string;
  sendEffort?: string;
  created?: number;
  started?: number;
  tokens?: number;
  input?: number;
  output?: number;
  cached?: number;
  cost?: number;
  estimated?: boolean;
  context?: number;
  turns?: number;
  calls?: number;
  errors?: number;
  current?: string;
  pinned?: boolean;
}
export interface LocalItem {
  entry: Entry;
  path?: string;
  root?: string;
  preview?: string;
  children?: string[];
}
export interface Detail {
  items: Activity[];
  next?: string;
  metrics?: Partial<Entry>;
  warning?: string;
}
const require = createRequire(import.meta.url);
type Connection = { prepare: (sql: string) => { all: (...v: unknown[]) => Row[] }; close: () => void };
function select(file: string, query: string): Row[] {
  let db: Connection | undefined;
  try {
    const sqlite = require('node:sqlite') as {
      DatabaseSync: new (path: string, opts: { readOnly: boolean }) => Connection;
    };
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    return db.prepare(query).all();
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
const safeId = /^[a-z0-9][a-z0-9_-]{0,128}$/i;
/** Bounded workers keep the next file moving when one directory or transcript is slow. */
export async function parallelMap<T, R>(input: T[], fn: (value: T) => Promise<R>, limit = 12): Promise<R[]> {
  let next = 0;
  const out = new Array<R>(input.length);
  await Promise.all(
    Array.from({ length: Math.min(limit, input.length) }, async () => {
      while (next < input.length) {
        const i = next++;
        out[i] = await fn(input[i]);
      }
    }),
  );
  return out;
}
async function list(dir: string, dirs = false) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true }))
      .filter((x) => (dirs ? x.isDirectory() : x.isFile()))
      .map((x) => x.name);
  } catch {
    return [];
  }
}
export function json(s: string): Row {
  try {
    return obj(JSON.parse(s));
  } catch {
    return {};
  }
}
function textParts(v: unknown): string {
  if (typeof v === 'string') return v;
  return rows(v)
    .filter((b) => ['text', 'input_text', 'output_text'].includes(str(b.type)))
    .map((b) => str(b.text))
    .join('\n');
}
const pretty = (v: unknown) => clean(typeof v === 'string' ? v : JSON.stringify(v ?? '', null, 2), 12000);
function activity(kind: Activity['kind'], text: unknown, at?: number, extra?: Partial<Activity>): Activity {
  return { kind, text: clean(text), at, ...extra };
}

export async function openHistoryFile(file: string, root: string) {
  const [real, base] = await Promise.all([fs.realpath(file), fs.realpath(root)]);
  const rel = path.relative(base, real);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !rel.endsWith('.jsonl'))
    throw new Error('会话文件不在已知目录内');
  return fs.open(real, 'r');
}

/** Read whole records backwards. An unbounded JSONL file never enters memory. */
async function windowAt(file: string, root: string, end?: number, bytes = 1024 * 1024, match?: string) {
  const handle = await openHistoryFile(file, root);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('会话文件不可用');
    const stop = Math.min(end ?? stat.size, stat.size);
    const pos = Math.max(0, stop - bytes);
    const buf = Buffer.alloc(stop - pos);
    const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
    const data = buf.subarray(0, bytesRead);
    const cut = pos ? data.indexOf(10) + 1 : 0;
    const start = pos + cut;
    const entries = data
      .subarray(cut)
      .toString('utf8')
      .split('\n')
      .filter((line) => line && (!match || line.includes(match)))
      .map(json);
    return { entries, stat, next: pos ? String(start < stop ? start : pos) : undefined };
  } finally {
    await handle.close();
  }
}
function toolCall(name: unknown, args: unknown, at?: number, id?: unknown): Activity {
  return activity('tool', pretty(args), at, { label: clean(name, 100) || '工具', id: str(id) || undefined });
}
export function parseLocalHistory(engine: string, records: Row[]): Activity[] {
  const out: Activity[] = [];
  for (const row of records) {
    const at = when(row.timestamp ?? row.created_at);
    const msg = obj(row.message);
    if (engine === 'claude') {
      if (row.isMeta || !['assistant', 'user'].includes(str(row.type))) continue;
      const role = row.type === 'assistant' ? 'assistant' : 'user';
      if (typeof msg.content === 'string') out.push(activity(role, msg.content, at));
      for (const block of rows(msg.content)) {
        if (block.type === 'text') out.push(activity(role, block.text, at));
        if (block.type === 'tool_use') out.push(toolCall(block.name, block.input, at, block.id));
        if (block.type === 'tool_result')
          out.push(
            activity('result', textParts(block.content), at, {
              id: str(block.tool_use_id),
              status: block.is_error ? 'error' : 'done',
            }),
          );
      }
    } else if (engine === 'agy') {
      if (row.type === 'USER_INPUT') out.push(activity('user', row.content, at));
      if (row.type === 'PLANNER_RESPONSE') {
        if (typeof row.content === 'string') out.push(activity('assistant', row.content, at));
        for (const t of rows(row.tool_calls)) out.push(toolCall(t.name, t.args, at, t.id));
      }
      if (row.type === 'GENERIC' && row.source === 'MODEL')
        out.push(activity('result', row.content, at, { label: '工具结果' }));
      if (row.type === 'ERROR_MESSAGE') out.push(activity('error', str(row.error) || str(obj(row.error).message), at));
    } else {
      const p = obj(row.payload);
      if (row.type === 'event_msg' && p.type === 'user_message') out.push(activity('user', p.message, at));
      if (row.type === 'event_msg' && p.type === 'agent_message') out.push(activity('assistant', p.message, at));
      if (row.type === 'event_msg' && p.type === 'error') out.push(activity('error', p.message, at));
      if (row.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call'))
        out.push(toolCall(p.name, p.arguments ?? p.input, at, p.call_id));
      if (row.type === 'response_item' && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output'))
        out.push(activity('result', pretty(p.output), at, { id: str(p.call_id) }));
    }
  }
  return out.filter((e) => e.text.trim() || e.kind === 'tool');
}
export function desktopDetail(result: Row): Detail {
  const thread = obj(result.thread);
  const page = obj(result.page);
  const turns = result.turnId && Array.isArray(result.items) ? [result] : rows(result.turns ?? thread.turns);
  if (page.order !== 'oldest_first') turns.reverse();
  const items: Activity[] = [];
  for (const turn of turns) {
    const start = when(turn.startedAt);
    if (str(turn.nextItemCursor))
      items.push({ kind: 'earlier', text: '本轮还有更早的步骤', id: 'items:' + str(turn.nextItemCursor) });
    for (const item of rows(turn.items)) {
      const at = when(item.createdAt ?? item.startedAt) ?? start;
      const type = str(item.type);
      if (type === 'userMessage') items.push(activity('user', textParts(item.content) || item.text, at));
      else if (type === 'agentMessage' || type === 'plan')
        items.push(activity('assistant', item.text ?? item.plan, when(turn.completedAt) ?? at));
      else if (
        [
          'commandExecution',
          'fileChange',
          'mcpToolCall',
          'dynamicToolCall',
          'webSearch',
          'collabAgentToolCall',
          'imageView',
          'imageGeneration',
          'toolCall',
        ].includes(type)
      ) {
        const name = str(item.tool ?? item.name) || type;
        const body = [
          item.command ?? item.query ?? item.arguments ?? item.changes ?? item.input ?? item.prompt,
          item.aggregatedOutput ?? item.output ?? item.result,
        ]
          .filter((v) => v !== undefined && v !== null)
          .map(pretty)
          .join('\n');
        items.push(
          activity('tool', body, at, {
            id: str(item.id),
            label: clean(name, 110),
            status: (num(item.exitCode) ?? 0) !== 0 ? 'error' : str(item.status),
            duration: num(item.durationMs),
          }),
        );
      }
    }
    if (turn.error)
      items.push(activity('error', str(obj(turn.error).message) || str(turn.error), when(turn.completedAt)));
  }
  const next = str(page.nextCursor ?? result.nextCursor);
  return { items: items.filter((i) => i.text || i.kind === 'tool'), next: next ? 'native:' + next : undefined };
}

interface Summary {
  stamp: string;
  meta: Partial<Entry>;
  children?: string[];
  usage?: Partial<Entry>;
}

// Claude may emit multiple blocks for the same message. Count its last usage
// record once. Each Antigravity planner request is one step.
async function measuredUsage(file: string, root: string, engine: string, page: Awaited<ReturnType<typeof windowAt>>) {
  if (page.stat.size > 64 * 1024 * 1024) return {};
  const seen = new Set<string>();
  let input = 0,
    output = 0,
    cached = 0;
  for (;;) {
    for (const row of [...page.entries].reverse()) {
      const msg = obj(row.message);
      const isClaude = engine === 'claude';
      if (isClaude ? row.type !== 'assistant' : row.type !== 'PLANNER_RESPONSE') continue;
      const usage = isClaude ? obj(msg.usage) : row;
      if (usage.input_tokens === undefined && usage.output_tokens === undefined) continue;
      const id = isClaude ? str(msg.id) : String(row.step_index ?? '');
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const cache = num(usage.cache_read_input_tokens ?? usage.cache_read_tokens) ?? 0;
      cached += cache;
      input += (num(usage.input_tokens) ?? 0) + (isClaude ? cache + (num(usage.cache_creation_input_tokens) ?? 0) : 0);
      output += num(usage.output_tokens) ?? 0;
    }
    if (!page.next) break;
    page = await windowAt(file, root, Number(page.next));
  }
  return input + output ? { tokens: input + output, input, output, cached } : {};
}

export class HistoryIndex {
  private summaries = new Map<string, Summary>();
  constructor(
    private readonly home = homedir(),
    private readonly codexHome = desktopCodexHome(),
  ) {}

  async codex(): Promise<LocalItem[]> {
    const dir = this.codexHome;
    const file = (await list(dir))
      .filter((f) => /^state(?:_\d+)?\.(?:sqlite|db)$/.test(f))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
    if (!file) return [];
    const items: LocalItem[] = [];
    const records = select(
      path.join(dir, file),
      'SELECT id,title,cwd,model,reasoning_effort,rollout_path,source,agent_nickname,agent_role,tokens_used,updated_at,created_at,originator,thread_source FROM threads WHERE archived=0 ORDER BY updated_at DESC LIMIT 2500',
    );
    for (const r of records) {
      const id = str(r.id);
      if (!safeId.test(id)) continue;
      const sub = obj(obj(json(str(r.source)).subagent).thread_spawn);
      const parent = str(sub.parent_thread_id);
      if (
        !parent &&
        (r.source !== 'vscode' ||
          (r.originator && r.originator !== 'Codex Desktop') ||
          (r.thread_source && r.thread_source !== 'user'))
      )
        continue;
      const name = title(r.title) || title(r.agent_nickname) || title(r.agent_role) || title(sub.agent_nickname);
      if (!name && !parent) continue;
      const root = path.join(dir, 'sessions');
      items.push({
        entry: {
          engine: 'codex-desktop',
          nativeId: id,
          key: 'codex-desktop:' + id,
          name: name || '子智能体',
          cwd: stripWinExtendedPrefix(str(r.cwd)),
          updated: when(r.updated_at) ?? 0,
          created: when(r.created_at),
          tokens: num(r.tokens_used) || undefined,
          effort: str(r.reasoning_effort),
          model: str(r.model),
          source: 'local',
          state: 'history',
          parent: parent ? 'codex-desktop:' + parent : undefined,
          relation: parent ? '子智能体' : undefined,
        },
        path: stripWinExtendedPrefix(str(r.rollout_path)),
        root,
      });
    }
    return items;
  }

  private async scan(
    file: string,
    root: string,
    engine: 'claude' | 'agy',
    id: string,
    parent?: string,
    existing?: Entry,
  ): Promise<LocalItem | undefined> {
    try {
      const stat = await fs.stat(file);
      const stamp = stat.size + '-' + stat.mtimeMs;
      let cached = this.summaries.get(file);
      if (cached?.stamp !== stamp) {
        const bytes = parent && engine === 'claude' ? 16384 : 65536;
        const first = await windowAt(file, root, bytes, bytes);
        const last = stat.size > bytes ? await windowAt(file, root, undefined, parent ? 16384 : 98304) : first;
        const raw = first === last ? first.entries : [...first.entries, ...last.entries];
        const initial = raw.find((r) => r.cwd);
        const prompt = parseLocalHistory(
          engine,
          first.entries.filter((r) => r.type === 'user' || r.type === 'USER_INPUT').slice(0, 3),
        ).find((x) => x.kind === 'user');
        const model = raw
          .map((r) => str(obj(r.message).model ?? r.model))
          .filter((v) => v && !v.startsWith('<'))
          .at(-1);
        const label = raw
          .map((r) => str(r.customTitle ?? r.aiTitle))
          .filter(Boolean)
          .at(-1);
        const totals = [...last.entries].reverse().find((e) => e.type === 'cost-state');
        const usage = Object.values(obj(totals?.modelUsage)).map(obj);
        const sum = (key: string) => usage.reduce((n, u) => n + (num(u[key]) ?? 0), 0);
        const input = sum('inputTokens') + sum('cacheReadInputTokens') + sum('cacheCreationInputTokens');
        const output = sum('outputTokens');
        const children =
          engine === 'agy' ? parseAgyTranscript(raw.map((r) => JSON.stringify(r)).join('\n')).members : undefined;
        cached = {
          stamp,
          children,
          meta: {
            name:
              title(label) || title(prompt?.text) || title([...raw].reverse().find((r) => r.lastPrompt)?.lastPrompt),
            cwd: str(initial?.cwd),
            model,
            effort: str([...raw].reverse().find((r) => r.effort)?.effort),
            created:
              when(raw.find((r) => r.timestamp || r.created_at)?.timestamp ?? raw[0]?.created_at) ?? stat.birthtimeMs,
            updated: Math.round(stat.mtimeMs),
            cost: totals?.hasUnknownModelCost ? undefined : num(totals?.totalCostUSD),
            ...(input + output ? { input, output, tokens: input + output, cached: sum('cacheReadInputTokens') } : {}),
          },
        };
        this.summaries.set(file, cached);
        if (this.summaries.size > 2000) this.summaries.delete(this.summaries.keys().next().value!);
      }
      const entry: Entry = {
        key: engine + ':' + id,
        engine,
        nativeId: id,
        source: 'local',
        state: 'history',
        ...cached.meta,
        name: existing?.name || cached.meta.name || (parent ? '子智能体' : '会话') + ' ' + id.slice(-6),
        updated: Math.max(cached.meta.updated ?? 0, existing?.updated ?? 0),
        cwd: existing?.cwd || cached.meta.cwd || '',
        parent,
        relation: parent ? '子智能体' : undefined,
      };
      if (existing) entry.state = existing.state;
      return { entry, path: file, root, children: cached.children };
    } catch {
      return undefined;
    }
  }

  async claude(): Promise<LocalItem[]> {
    const base = process.env.CLAUDE_CONFIG_DIR || path.join(this.home, '.claude');
    const root = path.join(base, 'projects');
    const sessions = path.join(base, 'sessions');
    const active = new Map<string, Row>();
    await parallelMap((await list(sessions)).filter((f) => f.endsWith('.json')).slice(0, 250), async (f) => {
      try {
        const row = json(await fs.readFile(path.join(sessions, f), 'utf8'));
        const pid = num(row.pid);
        if (!pid || pid < 1) return;
        process.kill(pid, 0);
        if (safeId.test(str(row.sessionId))) active.set(str(row.sessionId), row);
      } catch {
        /* stale session marker */
      }
    });
    const files: { file: string; id: string; parent?: string }[] = [];
    const projects = await parallelMap((await list(root, true)).slice(0, 500), async (dir) => {
      const project = path.join(root, dir);
      return (await list(project))
        .filter((x) => x.endsWith('.jsonl') && safeId.test(x.slice(0, -6)))
        .map((file) => ({ file: path.join(project, file), id: file.slice(0, -6) }));
    });
    files.push(...projects.flat().slice(0, 1500));
    const agents = await parallelMap(files, async ({ id, file }) => {
      const children = path.join(path.dirname(file), id, 'subagents');
      return (await list(children))
        .filter((f) => /^agent-[a-z0-9_-]+\.jsonl$/i.test(f))
        .map((name) => ({ file: path.join(children, name), id: id + '/' + name.slice(0, -6), parent: 'claude:' + id }));
    });
    files.push(...agents.flat().slice(0, 1500 - files.length));
    const items: LocalItem[] = [];
    await parallelMap(files, async (f) => {
      const found = await this.scan(f.file, root, 'claude', f.id, f.parent);
      if (!found) return;
      const live = active.get(f.id);
      if (live) {
        found.entry.state = live.waitingFor ? 'waiting' : state(live.status);
        found.entry.name = title(live.name) || found.entry.name;
        active.delete(f.id);
      }
      items.push(found);
    });
    for (const [id, v] of active)
      items.push({
        entry: {
          key: 'claude:' + id,
          nativeId: id,
          engine: 'claude',
          name: title(v.name) || 'Claude Code',
          state: state(v.status),
          updated: when(v.updatedAt) ?? 0,
          cwd: str(v.cwd),
          source: 'local',
        },
      });
    return items;
  }

  async agy(): Promise<LocalItem[]> {
    const base = path.join(this.home, '.gemini', 'antigravity-cli');
    const root = path.join(base, 'brain');
    const shared = path.join(this.home, '.gemini', 'antigravity', 'brain');
    const db = select(
      path.join(base, 'conversation_summaries.db'),
      'SELECT conversation_id,title,preview,step_count,last_modified_time,workspace_uris,status,parent_conversation_id,agent_name FROM conversation_summaries WHERE step_count>0 ORDER BY last_modified_time DESC LIMIT 500',
    );
    const summaries = new Map(db.map((r) => [str(r.conversation_id), r]));
    const ids = new Set([...summaries.keys(), ...(await list(root, true)).slice(0, 500)]);
    const items: LocalItem[] = [];
    await parallelMap([...ids], async (id) => {
      if (!safeId.test(id)) return;
      const r = summaries.get(id);
      let cwd = '';
      try {
        const uri = JSON.parse(str(r?.workspace_uris))[0];
        if (typeof uri === 'string' && uri.startsWith('file:')) cwd = fileURLToPath(uri);
      } catch {
        /* not reported */
      }
      const parent = r?.parent_conversation_id ? 'agy:' + str(r.parent_conversation_id) : undefined;
      const meta: Entry = {
        key: 'agy:' + id,
        engine: 'agy',
        nativeId: id,
        source: 'local',
        name: title(r?.title ?? r?.agent_name),
        cwd,
        state: state(r?.status),
        updated: when(r?.last_modified_time) ?? 0,
        parent,
        relation: parent ? '子智能体' : undefined,
      };
      let item: LocalItem | undefined;
      // Newer builds can keep the transcript in the shared brain. Only IDs from the CLI index qualify.
      for (const dir of r ? [root, shared] : [root]) {
        item = await this.scan(
          path.join(dir, id, '.system_generated', 'logs', 'transcript.jsonl'),
          dir,
          'agy',
          id,
          parent,
          meta,
        );
        if (item) break;
      }
      if (item) items.push(item);
      else if (r) items.push({ entry: meta, preview: clean(r.preview) });
    });
    const byId = new Map(items.map((i) => [i.entry.nativeId, i]));
    for (const item of items)
      for (const child of item.children ?? []) {
        const entry = byId.get(child)?.entry;
        if (entry && !entry.parent) {
          entry.parent = item.entry.key;
          entry.relation = '子智能体';
        }
      }
    return items;
  }

  async codexMetrics(item: LocalItem): Promise<Partial<Entry> | undefined> {
    if (!item.path || !item.root) return;
    const page = await windowAt(item.path, item.root, undefined, 1024 * 1024, '"token_count"');
    return this.usageMetrics(page.entries);
  }

  async detail(item: LocalItem, cursor?: string): Promise<Detail> {
    if (!item.path || !item.root)
      return {
        items: item.preview ? [activity('notice', item.preview)] : [],
        warning: '本地索引没有提供可读取的会话记录。',
      };
    if (cursor && !/^\d{1,16}$/.test(cursor)) throw new Error('无效的历史位置');
    const page = await windowAt(item.path, item.root, cursor ? Number(cursor) : undefined);
    const metrics: Partial<Entry> = {};
    const items = parseLocalHistory(item.entry.engine, page.entries);
    if (!cursor && !item.entry.tokens && (item.entry.engine === 'claude' || item.entry.engine === 'agy')) {
      const cached = this.summaries.get(item.path);
      const stamp = page.stat.size + '-' + page.stat.mtimeMs;
      const usage =
        (cached?.stamp === stamp ? cached.usage : undefined) ??
        (await measuredUsage(item.path, item.root, item.entry.engine, page));
      if (cached?.stamp === stamp) cached.usage = usage;
      Object.assign(metrics, usage);
    }
    if (item.entry.engine === 'codex-desktop') Object.assign(metrics, this.usageMetrics(page.entries));
    return { items, next: page.next, metrics };
  }

  private usageMetrics(entries: Row[]) {
    const metrics: Partial<Entry> = {};
    const last = [...entries].reverse().find((row) => obj(row.payload).type === 'token_count' && obj(row.payload).info);
    const info = obj(obj(last?.payload).info);
    const total = obj(info.total_token_usage);
    if (num(total.total_tokens)) {
      metrics.tokens = num(total.total_tokens);
      metrics.input = num(total.input_tokens);
      metrics.output = num(total.output_tokens);
      metrics.cached = num(total.cached_input_tokens);
      const window = num(info.model_context_window),
        used = num(obj(info.last_token_usage).total_tokens);
      if (window && used) metrics.context = Math.min(100, Math.round((100 * used) / window));
    }
    return metrics;
  }
}

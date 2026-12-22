import type { SessionManager } from '../session-manager.js';
import type { RunLedgerRow } from '../run-ledger.js';
import { deployment, engineEnabled, featureEnabled } from '../deployment.js';
import { ENGINE_TYPES } from '../types.js';
import { getCodexDesktopRelay } from '../codex-desktop-relay.js';
import { McpReceiptIndex } from './mcp-relations.js';
import { DetailCache } from './detail-cache.js';
import {
  HistoryIndex,
  clean,
  desktopDetail,
  rows,
  state,
  str,
  title,
  when,
  type Activity,
  type Detail,
  type Entry,
  type LocalItem,
} from './history.js';

const DESKTOP = 'codex-desktop';
const cutoff = () => new Date(Date.now() - 7 * 86400000).toISOString();
type Host = Pick<
  SessionManager,
  | 'monitorSessions'
  | 'monitorMessages'
  | 'listPersistedSessions'
  | 'workflowList'
  | 'workflowStatus'
  | 'getRunLedger'
  | 'codexDesktopRead'
  | 'codexDesktopThreads'
>;

function readOnlyView(entries: Entry[]) {
  return entries
    .map((e) => ({
      ...e,
      name: title(e.name) || e.managed || '未命名会话',
      current: clean(e.current, 200),
      model: clean(e.model, 100),
      ...(e.sendModel && { sendModel: clean(e.sendModel, 100) }),
    }))
    .sort((a, b) => b.updated - a.updated);
}

export class Monitor {
  private sources = new Map<string, LocalItem>();
  private files: LocalItem[] = [];
  private native: LocalItem[] = [];
  private ledger: RunLedgerRow[] = [];
  private readonly mcp = new McpReceiptIndex();
  private readonly pages = new DetailCache();
  private entries = new Map<string, Entry>();
  private records = new Map<string, RunLedgerRow[]>();
  private lastLocal = 0;
  private lastDesktop = 0;
  private lastLedger = 0;
  private pending?: Promise<void>;
  private localReady?: Promise<void>;
  private opening?: Promise<unknown>;
  private issues = new Set<string>();
  constructor(
    private readonly host: Host,
    private readonly history = new HistoryIndex(),
    private readonly relay = () => getCodexDesktopRelay().status(),
  ) {}

  private async discover(force: boolean) {
    const now = Date.now();
    const core = featureEnabled('core');
    const desktop = core && engineEnabled(DESKTOP);
    const relay = desktop ? this.relay() : {};
    const refreshLocal = core && (force || now - this.lastLocal >= 12000);
    const local = async () => {
      if (!refreshLocal) return;
      const load = async (engine: 'codex-desktop' | 'claude' | 'agy') => {
        if (!engineEnabled(engine)) return [];
        try {
          const results = await this.history[engine === DESKTOP ? 'codex' : engine]();
          if (engine === DESKTOP) {
            const visible = results.filter(({ entry }) => entry.nativeId !== relay.executorThreadId);
            await this.mcp.refresh(new Map(visible.map((item) => [item.entry.key, item])));
          }
          this.issues.delete(engine);
          return results;
        } catch {
          this.issues.add(engine);
          return [];
        }
      };
      this.files = (await Promise.all([load(DESKTOP), load('claude'), load('agy')])).flat();
      this.lastLocal = Date.now();
    };
    const live = async () => {
      if (!desktop || !relay.configured || (!force && now - this.lastDesktop < 5000)) return;
      try {
        // The mixed recent feed queries other hosts and providers before filtering.
        const data = await this.host
          .codexDesktopThreads({ mode: 'history', source: 'codex', hostId: 'local', limit: 50 })
          .catch(() => this.host.codexDesktopThreads({ mode: 'recent', limit: 50 }));
        const pinned = rows(data.pinnedThreads);
        this.native = [...rows(data.threads), ...pinned]
          .filter((d) => d.kind === 'codex' && d.id && (!d.hostId || d.hostId === 'local'))
          .map((d) => {
            const flags = Array.isArray(d.activeFlags) ? d.activeFlags.join(' ') : '';
            return {
              entry: {
                engine: DESKTOP,
                nativeId: str(d.id),
                key: DESKTOP + ':' + str(d.id),
                name: title(d.title) || title(d.summary) || 'Codex Desktop',
                cwd: str(d.cwd),
                created: when(d.createdAt),
                updated: when(d.updatedAt) ?? 0,
                model: str(d.model),
                effort: str(d.reasoningEffort),
                state: /waiting|approval|input/i.test(flags) ? 'waiting' : state(d.status),
                source: 'desktop',
                pinned: pinned.includes(d),
              },
            };
          });
        this.issues.delete('relay');
      } catch {
        this.issues.add('relay');
        this.native = [];
      }
      this.lastDesktop = Date.now();
    };
    this.localReady = local();
    await Promise.all([this.localReady, live()]);
  }

  private indexSources(force: boolean) {
    const now = Date.now();
    if (force || now - this.lastLedger > 15000) {
      this.ledger = this.host
        .getRunLedger({ since: cutoff(), limit: 1500 })
        .rows.filter((r) => engineEnabled(r.engine));
      this.lastLedger = now;
    }
    const index = new Map<string, LocalItem>();
    const excluded = featureEnabled('core') && engineEnabled(DESKTOP) ? this.relay().executorThreadId : undefined;
    const known = new Set(this.files.map((f) => f.entry.key));
    for (const item of this.files) {
      const { entry } = item;
      if (entry.engine === DESKTOP && (entry.nativeId === excluded || (entry.parent && !known.has(entry.parent))))
        continue;
      index.set(entry.key, item);
    }
    for (const { entry } of this.native) {
      if (entry.nativeId === excluded) continue;
      const local = index.get(entry.key);
      index.set(entry.key, {
        ...local,
        entry: {
          ...local?.entry,
          ...entry,
          model: entry.model || local?.entry.model,
          effort: entry.effort || local?.entry.effort,
        },
      });
    }
    this.sources = index;
  }

  async snapshot(force = false, wait = true) {
    const now = Date.now();
    const core = featureEnabled('core');
    const desktop = core && engineEnabled(DESKTOP);
    const refresh = force && now - Math.max(this.lastLocal, this.lastDesktop) > 1500;
    if (force) this.pages.clear();
    if (
      !this.pending &&
      core &&
      (refresh ||
        now - this.lastLocal >= 12000 ||
        (desktop && this.relay().configured && now - this.lastDesktop >= 5000))
    ) {
      this.pending = this.discover(refresh).finally(() => {
        this.pending = undefined;
      });
    }
    // Publish the local index first. The UI joins this same refresh for live status.
    if (wait || force) await this.pending;
    else if (!this.entries.size) {
      await this.localReady;
      if (!this.files.some((f) => f.entry.engine === DESKTOP)) await this.pending;
    }
    this.indexSources(refresh);
    const all = new Map<string, Entry>();
    for (const [k, item] of this.sources) all.set(k, { ...item.entry });
    const live = core ? this.host.monitorSessions() : [];
    const byName = new Map<string, string>();
    const parents = new Map<string, string>();
    const assigned = new Map<string, string>();
    const add = (name: string, engine: string, id?: string) => {
      const local = id ? all.get(engine + ':' + id) : undefined;
      const key = local && !assigned.has(local.key) ? local.key : 'managed:' + name;
      byName.set(name, key);
      assigned.set(key, name);
      return { key, local };
    };
    for (const { info: s, busy, started, ended, error, updated, current, run, effort } of live) {
      const engine = s.engine ?? 'claude';
      const id = str(s.desktopState?.threadId) || s.claudeSessionId;
      const { key, local } = add(s.name, engine, id);
      const parent = s.executorOf || s.delegatedBy || s.swarmOf;
      if (parent) parents.set(key, parent);
      const stats = s.stats;
      const tokens = stats.tokensIn + stats.tokensOut;
      const e: Entry = {
        ...local,
        key,
        engine,
        nativeId: id,
        source: 'managed',
        managed: s.name,
        name: local?.name || s.name,
        cwd: s.cwd,
        state: s.paused
          ? 'paused'
          : busy
            ? 'active'
            : local?.state === 'active' || local?.state === 'waiting'
              ? local.state
              : error
                ? 'error'
                : 'idle',
        created: when(s.created),
        updated: Math.max(updated, local?.updated ?? 0),
        model:
          engine === DESKTOP ? local?.model || s.reportedModel || s.model : s.reportedModel || s.model || local?.model,
        effort:
          engine === DESKTOP ? local?.effort || (effort !== 'auto' ? effort : undefined) : effort || local?.effort,
        ...(engine === DESKTOP && { sendModel: s.model, sendEffort: effort === 'auto' ? undefined : effort }),
        cost: s.costUsd ?? local?.cost,
        turns: stats.turns,
        context: stats.contextPercent || undefined,
        calls: stats.toolCalls,
        errors: stats.toolErrors,
        started: busy ? started : undefined,
        current: busy ? current : error,
        estimated: stats.tokensEstimated,
        ...(tokens ? { tokens, input: stats.tokensIn, output: stats.tokensOut, cached: stats.cachedTokens } : {}),
        ...(run ? { parent: 'run:' + run, relation: '任务成员' } : {}),
        ...(parent ? { relation: s.executorOf ? '执行' : s.delegatedBy ? '委派' : '协作' } : {}),
      };
      if (ended && ended > e.updated) e.updated = ended;
      all.set(key, e);
    }
    for (const s of core ? this.host.listPersistedSessions() : []) {
      if (byName.has(s.name)) continue;
      const engine = s.engine ?? 'claude';
      const { key, local } = add(s.name, engine, s.claudeSessionId);
      all.set(key, {
        key,
        engine,
        source: 'saved',
        state: 'history',
        name: s.desktopThreadTitle || s.name,
        cwd: s.cwd,
        nativeId: s.claudeSessionId,
        model: s.model,
        created: when(s.originalCreated),
        updated: s.lastActivity,
        ...local,
        saved: s.name,
      });
    }
    const modes = featureEnabled('modes'),
      loop = featureEnabled('autoloop');
    if (modes || loop) {
      for (const run of this.host.workflowList({ limit: 100 })) {
        if (run.workflow === 'autoloop' ? !loop : !modes) continue;
        const key = 'run:' + run.runId;
        const item: Entry = {
          key,
          name: run.workflow + ' · ' + run.runId,
          cwd: run.cwd,
          engine: 'run',
          source: 'workflow',
          nativeId: run.runId,
          created: when(run.createdAt),
          updated: when(run.updatedAt) ?? 0,
          current: run.error || run.currentNode,
          state: run.detached ? 'paused' : state(run.state),
          cost: run.costUsd,
        };
        all.set(key, item);
        if (!run.endedAt) {
          try {
            const parent = this.host.workflowStatus(run.runId).parentSession;
            if (parent) parents.set(key, parent);
          } catch {
            /* run just ended */
          }
        }
      }
    }
    for (const { info: s } of live) {
      for (const d of s.delegates ?? []) if ('runId' in d && d.runId) parents.set('run:' + d.runId, s.name);
    }
    const { links, targets } = this.mcp.resolve(all, byName, this.ledger);
    const rowsBySession = new Map<string, RunLedgerRow[]>();
    for (const r of this.ledger) {
      if (!core) continue;
      if (r.parent && !all.has('run:' + r.parent)) continue;
      const named = all.get(byName.get(r.session) ?? '');
      const sameSession = named?.engine === r.engine && (!named.created || named.created <= Date.parse(r.ts));
      const k = targets.get(r) ?? (sameSession ? named.key : 'ledger:' + r.session);
      if (!rowsBySession.has(k)) rowsBySession.set(k, []);
      rowsBySession.get(k)!.push(r);
    }
    for (const [k, records] of rowsBySession) {
      const last = records.reduce((a, b) => (a.ts > b.ts ? a : b));
      if (!all.has(k)) {
        all.set(k, {
          key: k,
          name: last.session,
          engine: last.engine,
          source: 'ledger',
          model: last.model,
          updated: when(last.ts) ?? 0,
          cwd: last.cwd,
          state: last.ok ? 'done' : 'error',
          estimated: records.some((r) => r.tokensEstimated),
          turns: records.length,
          tokens: records.reduce((n, r) => n + r.tokensIn + r.tokensOut, 0) || undefined,
          cost: records.reduce((n, r) => n + r.costUsd, 0),
        });
        if (!byName.has(last.session)) byName.set(last.session, k);
      }
      const e = all.get(k)!;
      if (links.has(k) && e.source === 'local') {
        e.model ||= last.model;
        e.turns ??= records.length;
        e.cost ??= records.reduce((n, r) => n + r.costUsd, 0);
        if (e.tokens == null) {
          e.input = records.reduce((n, r) => n + r.tokensIn, 0);
          e.output = records.reduce((n, r) => n + r.tokensOut, 0);
          e.cached = records.reduce((n, r) => n + r.cachedTokens, 0);
          e.tokens = e.input + e.output;
          e.estimated = records.some((r) => r.tokensEstimated);
        }
      }
      if (last.delegatedBy && !parents.has(k)) parents.set(k, last.delegatedBy);
      if (last.parent && !e.parent) {
        e.parent = 'run:' + last.parent;
        e.relation = '任务成员';
      }
    }
    for (const [key, parent] of parents) {
      const entry = all.get(key),
        pk = byName.get(parent);
      if (entry && pk && key !== pk) {
        entry.parent = pk;
        entry.relation ??= '委派';
      }
    }
    this.records = rowsBySession;
    for (const [key, link] of links) {
      const entry = all.get(key);
      if (!entry || entry.parent || parents.has(key)) continue;
      entry.parent = link.parent;
      entry.relation = 'MCP 调用';
      if (entry.source === 'local') {
        entry.name = link.name;
        if (link.stopped && entry.updated <= link.stopped && ['idle', 'history'].includes(entry.state)) {
          entry.state = 'done';
          entry.updated = link.stopped;
        }
      }
    }
    const seen = new Set<string>();
    for (const e of all.values()) {
      if (!e.parent) continue;
      seen.clear();
      let at: Entry | undefined = e;
      while (at?.parent && !seen.has(at.key)) {
        seen.add(at.key);
        at = all.get(at.parent);
      }
      if (!at || at.parent) delete e.parent;
    }
    const relay = core && engineEnabled(DESKTOP) ? this.relay() : undefined;
    this.entries = all;
    return {
      entries: readOnlyView([...all.values()]),
      refreshing: !!this.pending,
      engines: deployment()?.engines ?? ENGINE_TYPES.filter((e) => e !== 'gemini'),
      features: deployment()?.features ?? { core: true, modes: true, messaging: true, autoloop: true, ultraapp: true },
      relay: relay ? { connected: !!relay.connected, configured: !!relay.configured } : undefined,
      issues: [...this.issues],
      updated: Date.now(),
    };
  }

  async detail(key: string, cursor?: string): Promise<Detail | undefined> {
    if (!key || key.length > 600 || (cursor && cursor.length > 4096)) return;
    if (!this.entries.has(key) || Date.now() - this.lastLocal > 30000) {
      this.opening ??= this.snapshot(false, false).finally(() => {
        this.opening = undefined;
      });
      await this.opening;
      if (!this.entries.has(key) && this.pending) await this.snapshot();
    }
    const entry = this.entries.get(key);
    if (!entry) return;
    const relay = entry.engine === DESKTOP ? this.relay() : undefined;
    if (relay?.executorThreadId && relay.executorThreadId === entry.nativeId) return;
    const source = this.sources.get(key);
    const useNative =
      entry.engine === DESKTOP &&
      !!relay?.configured &&
      entry.relation !== '子智能体' &&
      (!cursor || cursor.startsWith('native:') || cursor.startsWith('items:'));
    return this.pages.read(entry, source, cursor, useNative, () => this.readDetail(entry, source, cursor, useNative));
  }

  private async readDetail(
    entry: Entry,
    source: LocalItem | undefined,
    cursor: string | undefined,
    useNative: boolean,
  ): Promise<Detail> {
    let detail: Detail = { items: [] };
    if (source) {
      try {
        if (useNative) {
          try {
            const [response, metrics] = await Promise.all([
              this.host.codexDesktopRead({
                target: entry.nativeId!,
                itemLimit: 100,
                includeOutputs: true,
                ...(cursor?.startsWith('items:')
                  ? { itemCursor: cursor.slice(6) }
                  : { turnLimit: 6, ...(cursor ? { cursor: cursor.slice(7) } : {}) }),
              }),
              !cursor && source.path ? this.history.codexMetrics(source).catch(() => undefined) : undefined,
            ]);
            detail = desktopDetail(response);
            if (metrics) detail.metrics = metrics;
          } catch {
            if (cursor || !source.path) throw new Error('会话暂时不可用');
            detail = await this.history.detail(source);
            detail.warning = '桌面端暂时不可用，已显示本地记录。';
          }
        } else detail = await this.history.detail(source, cursor);
      } catch {
        detail.warning = '无法读取此页会话记录，请刷新后重试。';
      }
    }
    if (!cursor && entry.managed) {
      const messages = this.host
        .monitorMessages(entry.managed)
        .map((m) => ({ ...m, text: clean(m.text), label: clean(m.label, 120) }));
      if (!detail.items.length) detail.items = messages;
    }
    if (entry.source === 'workflow' && entry.nativeId) {
      const run = this.host.workflowStatus(entry.nativeId);
      for (const n of Object.values(run.nodes)) {
        detail.items.push({
          kind: n.error ? 'error' : 'tool',
          label: clean(n.id) + ' · ' + n.kind,
          text: clean(n.error ?? n.output) || n.state,
          status: n.state,
          at: when(n.startedAt),
          duration: n.endedAt && n.startedAt ? Date.parse(n.endedAt) - Date.parse(n.startedAt) : undefined,
        });
      }
    }
    const records =
      entry.source === 'workflow'
        ? this.ledger.filter((r) => r.parent === entry.nativeId)
        : (this.records.get(entry.key) ?? []);
    if (!cursor && !detail.items.length)
      detail.items = records
        .map(
          (r): Activity => ({
            kind: r.ok ? 'tool' : 'error',
            label: r.engine + ' · 第 ' + r.turn + ' 轮',
            status: r.ok ? 'done' : 'error',
            at: when(r.ts),
            duration: r.durationMs,
            text:
              clean(r.error) ||
              '工具调用 ' +
                r.toolCalls +
                ' 次 · ' +
                (r.tokensEstimated ? '约 ' : '') +
                (r.tokensIn + r.tokensOut) +
                ' tokens',
          }),
        )
        .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    return detail;
  }
}

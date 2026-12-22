import { stat } from 'node:fs/promises';
import type { RunLedgerRow } from '../run-ledger.js';
import { json, obj, openHistoryFile, parallelMap, rows, str, when, type Entry, type LocalItem } from './history.js';

interface Receipt {
  tool: 'session_start' | 'session_send' | 'session_stop';
  name: string;
  engine?: string;
  nativeId?: string;
  created?: number;
  start?: number;
  end: number;
}

// Only structured, successful tool completions count. In particular, neither quoted
// tool calls nor the wrapper's temporary stats.sessionId identify a native child.
function receipt(line: string, thread: string): Receipt | undefined {
  const record = json(line);
  const p = obj(record.payload);
  if (record.type !== 'event_msg' || p.type !== 'item_completed' || p.thread_id !== thread) return;
  const item = obj(p.item);
  const { tool } = item;
  if (
    item.type !== 'McpToolCall' ||
    !['clawo', 'claw-orchestrator'].includes(str(item.server)) ||
    item.status !== 'completed' ||
    (tool !== 'session_start' && tool !== 'session_send' && tool !== 'session_stop')
  )
    return;
  const result = obj(item.result);
  const output = json(str(rows(result.content).find((c) => c.type === 'text')?.text));
  const name = str(obj(item.arguments).name) || str(output.name);
  const end = when(p.completed_at_ms) ?? when(record.timestamp);
  if (!name || !end || result.isError || output.ok !== true || (output.name && output.name !== name)) return;
  return {
    tool,
    name,
    end,
    start: when(p.started_at_ms),
    engine: str(output.engine) || undefined,
    created: when(output.created),
    nativeId: str(output.sessionId) || str(output.claudeSessionId) || undefined,
  };
}

interface FileIndex {
  file: string;
  ino: number;
  size: number;
  modified: number;
  // Unread byte ranges. Read recent pages first and keep older pages for later refreshes.
  pending: [number, number][];
  tail: number;
  calls: Receipt[];
}

const PAGE = 4 * 1024 * 1024;

// A send's ledger write happens inside its MCP request. Exclude other turns
// with the same name, including engine-initiated work in the same interval.
function matchTurn(call: Receipt, engine: string | undefined, records: RunLedgerRow[]) {
  const { start, end } = call;
  if (call.tool !== 'session_send' || !start) return;
  const matching = records.filter((r) => {
    if (r.origin === 'engine' || (engine && engine !== r.engine)) return false;
    const ts = Date.parse(r.ts);
    return ts >= start && ts <= end;
  });
  return matching.length === 1 ? matching[0] : undefined;
}

async function readPage(index: FileIndex, root: string, thread: string) {
  const handle = await openHistoryFile(index.file, root);
  try {
    const [from, end] = index.pending.at(-1)!;
    const pos = Math.max(from, end - PAGE);
    const buf = Buffer.alloc(end - pos);
    const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
    if (bytesRead !== buf.length) return bytesRead;
    index.pending.pop();
    // A record crossing the left boundary belongs to the next (older) page.
    const cut = pos > from ? buf.indexOf(10) + 1 : 0;
    if (pos > from) index.pending.push([from, cut === bytesRead ? pos : pos + cut]);
    // Resume from the last line break if the writer is still appending a record.
    const stop = buf.lastIndexOf(10) + 1;
    if (end === index.size) index.tail = pos + stop;
    if (buf.includes('"McpToolCall"')) {
      for (const line of buf.subarray(cut, stop).toString('utf8').split('\n')) {
        if (!line.includes('"McpToolCall"') || !line.includes('"session_')) continue;
        const call = receipt(line, thread);
        if (call) index.calls.push(call);
      }
    }
    return bytesRead;
  } finally {
    await handle.close();
  }
}

export class McpReceiptIndex {
  private cache = new Map<string, FileIndex>();

  async refresh(sources: Map<string, LocalItem>) {
    for (const key of this.cache.keys()) if (!sources.get(key)?.path) this.cache.delete(key);
    let budget = 8 * PAGE;
    await parallelMap(
      [...sources],
      async ([key, { entry, path, root }]) => {
        if (budget <= 0 || entry.engine !== 'codex-desktop' || !path || !root || !entry.nativeId) return;
        try {
          const info = await stat(path);
          if (!info.isFile() || budget <= 0) return;
          let index = this.cache.get(key);
          if (
            !index ||
            index.file !== path ||
            index.ino !== info.ino ||
            info.size < index.size ||
            (info.size === index.size && info.mtimeMs !== index.modified)
          ) {
            index = { file: path, ino: info.ino, size: 0, modified: 0, pending: [], tail: 0, calls: [] };
            this.cache.set(key, index);
          }
          if (info.size > index.size) {
            index.pending.push([index.tail, info.size]);
            index.size = info.size;
            index.modified = info.mtimeMs;
          }
          const range = index.pending.at(-1);
          if (range) {
            budget -= Math.min(PAGE, range[1] - range[0]);
            await readPage(index, root, entry.nativeId);
          }
        } catch {
          // A missing, rotated or out-of-root rollout must not hide the conversation.
          this.cache.delete(key);
        }
      },
      6,
    );
  }

  resolve(entries: Map<string, Entry>, byName: Map<string, string>, ledger: RunLedgerRow[]) {
    const links = new Map<string, { parent: string; name: string; stopped?: number }>();
    const targets = new Map<RunLedgerRow, string>();
    const turns = new Map<string, RunLedgerRow[]>();
    for (const row of ledger) {
      if (!turns.has(row.session)) turns.set(row.session, []);
      turns.get(row.session)!.push(row);
    }
    const byId = new Map<string, Entry[]>();
    for (const e of entries.values()) {
      if (e.nativeId && e.engine !== 'run') {
        const matches = byId.get(e.nativeId) ?? [];
        matches.push(e);
        byId.set(e.nativeId, matches);
      }
    }
    for (const [parent, index] of this.cache) {
      if (!entries.has(parent)) continue;
      const starts = new Map<string, Receipt>();
      const open = new Map<string, string>();
      for (const call of index.calls.sort((a, b) => a.end - b.end)) {
        const { name, tool, nativeId } = call;
        if (tool === 'session_stop') {
          const link = links.get(open.get(name) ?? '');
          if (link?.parent === parent) link.stopped = call.end;
          starts.delete(name);
          open.delete(name);
          continue;
        }
        if (tool === 'session_start') {
          starts.set(name, call);
          open.delete(name);
        }
        const creation = starts.get(name);
        const engine = call.engine ?? creation?.engine;
        const named = entries.get(byName.get(name) ?? '');
        const candidates = nativeId ? byId.get(nativeId)?.filter((e) => !engine || engine === e.engine) : undefined;
        const native = candidates?.length === 1 ? candidates[0] : undefined;
        // A name alone is reusable. Before the first send, require the precise creation timestamp.
        const managed =
          creation?.created &&
          named?.created === creation.created &&
          named.engine === engine &&
          (!nativeId || !named.nativeId || named.nativeId === nativeId)
            ? named
            : undefined;
        const row = matchTurn(call, engine ?? native?.engine, turns.get(name) ?? []);
        const key =
          native?.key ??
          managed?.key ??
          (row && 'ledger:mcp:' + row.engine + ':' + (nativeId || name + ':' + call.end));
        if (!key || key === parent) continue;
        if (row) targets.set(row, key);
        if (!links.has(key) || links.get(key)?.parent === parent) links.set(key, { parent, name });
        open.set(name, key);
      }
    }
    return { links, targets };
  }
}

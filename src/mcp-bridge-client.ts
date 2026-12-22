/**
 * MCP's connection to the Claw control plane. Discovery only reads the documented
 * authenticated /tool endpoint; a dispatched operation is never retried against
 * a different manager (in particular after an interrupted streamed send).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { readSseEvents, type ToolUpdate, type TurnStreamEvent } from './turn-stream.js';
import { deployment, DeploymentDeniedError, parseDeployment } from './deployment.js';

export const DEFAULT_CLAW_API_URL = 'http://127.0.0.1:18796';

export interface ClawToolResult {
  content: Array<{ type: string; text?: string }>;
  details: unknown;
}

export interface ClawBridgeExecuteOptions {
  toolCallId?: string;
  signal?: AbortSignal;
  onUpdate?: ToolUpdate;
}

/** An owned manager, optionally with the shared HTTP server bound before return. */
export interface ClawLocalRuntime {
  execute(name: string, args: Record<string, unknown>, options?: ClawBridgeExecuteOptions): Promise<ClawToolResult>;
  stop(): void | Promise<void>;
}

export interface SharedClawServer {
  baseUrl: string;
  tools: Array<{ name: string; description?: string }>;
}

export interface ClawServerDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  readToken?: () => string | undefined;
  probeTimeoutMs?: number;
}

export interface ClawMcpBridgeOptions extends ClawServerDiscoveryOptions {
  /** `shared` is false for the explicit standalone mode and under Vitest. */
  createLocal(options: { shared: boolean; baseUrl: string }): Promise<ClawLocalRuntime>;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function baseUrlFor(options: ClawServerDiscoveryOptions): string {
  const env = options.env ?? process.env;
  const raw = options.baseUrl ?? env.CLAWO_API_URL ?? DEFAULT_CLAW_API_URL;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('CLAWO_API_URL must be an HTTP(S) server URL without credentials, query or fragment');
  }
  return url.toString().replace(/\/+$/, '');
}

/** Read only; connecting must never change a server's authentication policy. */
export function readClawAuthToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.CLAWO_AUTH_TOKEN || env.OPENCLAW_SERVER_TOKEN;
  if (explicit && explicit !== 'disabled') return explicit;
  try {
    return fs.readFileSync(path.join(os.homedir(), '.openclaw', 'server-token'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function authHeaders(options: ClawServerDiscoveryOptions): Record<string, string> {
  const token = options.readToken ? options.readToken() : readClawAuthToken(options.env);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function httpFailure(status: number): Error {
  if (status === 401 || status === 403) {
    return new Error(
      `Claw server authentication failed (HTTP ${status}). Set CLAWO_AUTH_TOKEN or OPENCLAW_SERVER_TOKEN to the server's token, or use its ~/.openclaw/server-token file. No standalone fallback was started.`,
    );
  }
  return new Error(`Claw server request failed (HTTP ${status}); no operation was retried on another manager`);
}

/**
 * A bounded, read-only discovery. An unavailable listener returns null; an HTTP
 * refusal, failed authentication or an unrelated service is a hard failure.
 * Vitest never contacts the user's real server, even when imported accidentally.
 */
export async function discoverSharedClawServer(
  options: ClawServerDiscoveryOptions = {},
): Promise<SharedClawServer | null> {
  const env = options.env ?? process.env;
  if (env.VITEST || env.CLAWO_MCP_STANDALONE === '1') return null;
  const baseUrl = baseUrlFor(options);
  let response: Response;
  try {
    response = await (options.fetch ?? globalThis.fetch)(`${baseUrl}/tool`, {
      headers: authHeaders(options),
      signal: AbortSignal.timeout(options.probeTimeoutMs ?? 1000),
      redirect: 'error',
    });
  } catch {
    return null;
  }
  if (!response.ok) throw httpFailure(response.status);
  const payload: unknown = await response.json();
  if (
    !object(payload) ||
    payload.ok !== true ||
    !Array.isArray(payload.tools) ||
    !payload.tools.every((tool) => object(tool) && typeof tool.name === 'string')
  ) {
    throw new Error(`The service at ${baseUrl} did not return Claw's /tool listing; refusing a competing manager`);
  }
  // The server decides implicit engines, restores sessions and starts child
  // work. A local tool filter cannot enforce a narrower deployment on it.
  const local = deployment();
  const remote = payload.deployment === undefined ? undefined : parseDeployment(payload.deployment);
  if (JSON.stringify(local) !== JSON.stringify(remote)) {
    throw new Error(
      'Claw deployment mismatch. Restart the shared server and MCP clients with the same deployment file.',
    );
  }
  return { baseUrl, tools: payload.tools as SharedClawServer['tools'] };
}

/** The same OpenClaw result envelope the in-process plugin produces. */
export function normalizeClawToolResult(details: unknown): ClawToolResult {
  if (object(details) && Array.isArray(details.content) && 'details' in details) {
    return details as unknown as ClawToolResult;
  }
  const text = JSON.stringify(details, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2);
  return { content: [{ type: 'text', text: text ?? 'null' }], details };
}

export class ClawMcpBridgeClient {
  private connection?: Promise<void>;
  private local?: ClawLocalRuntime;
  private remote?: SharedClawServer;
  private mode: 'idle' | 'shared' | 'local' | 'standalone' | 'closed' = 'idle';

  constructor(private readonly options: ClawMcpBridgeOptions) {}

  get status(): { mode: 'idle' | 'shared' | 'local' | 'standalone' | 'closed'; baseUrl?: string } {
    return { mode: this.mode, ...(this.remote ? { baseUrl: this.remote.baseUrl } : {}) };
  }

  /** Concurrent first calls share discovery and a single bind attempt. */
  async connect(): Promise<void> {
    if (this.mode === 'closed') throw new Error('Claw MCP bridge is closed');
    this.connection ??= this.connectOnce();
    await this.connection;
  }

  private async connectOnce(): Promise<void> {
    const env = this.options.env ?? process.env;
    const standalone = env.CLAWO_MCP_STANDALONE === '1' || Boolean(env.VITEST);
    const baseUrl = baseUrlFor(this.options);
    if (!standalone) {
      this.remote = (await discoverSharedClawServer(this.options)) ?? undefined;
      if (this.remote) {
        this.mode = 'shared';
        return;
      }
      // An explicit endpoint is a connection choice, not permission to start an
      // unrelated default-port manager when that endpoint cannot be reached.
      if (this.options.baseUrl || env.CLAWO_API_URL) {
        throw new Error(`Claw server at ${baseUrl} is unavailable; start that server or use CLAWO_MCP_STANDALONE=1`);
      }
    }
    try {
      this.local = await this.options.createLocal({ shared: !standalone, baseUrl });
      this.mode = standalone ? 'standalone' : 'local';
    } catch (error) {
      // The local factory must have stopped its unbound manager before throwing.
      // A winner of the startup race owns the port; only a read-only re-probe is
      // allowed here, before any actual tool call has run.
      if (!standalone && object(error) && error.code === 'EADDRINUSE') {
        this.remote = (await discoverSharedClawServer(this.options)) ?? undefined;
        if (this.remote) {
          this.mode = 'shared';
          return;
        }
      }
      throw error;
    }
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    options: ClawBridgeExecuteOptions = {},
  ): Promise<ClawToolResult> {
    await this.connect();
    if (this.local) return this.local.execute(name, args, options);
    if (!this.remote) throw new Error('Claw MCP bridge has no connected manager');
    if (!this.remote.tools.some((tool) => tool.name === name)) {
      throw new Error(`The connected Claw server does not expose '${name}'; update the server to use this tool`);
    }
    const streaming = name === 'session_send' && Boolean(options.onUpdate);
    // Do not catch/reconnect/replay this request: its effect may already have
    // happened even if fetch or the stream later fails.
    const response = await (this.options.fetch ?? globalThis.fetch)(
      `${this.remote.baseUrl}${streaming ? '/session/send' : `/tool/${encodeURIComponent(name)}`}`,
      {
        method: 'POST',
        headers: {
          ...authHeaders(this.options),
          'Content-Type': 'application/json',
          ...(streaming ? { Accept: 'text/event-stream' } : {}),
        },
        body: JSON.stringify(args),
        signal: options.signal,
        redirect: 'error',
      },
    );
    if (response.status === 403) {
      const denial: unknown = await response.json().catch(() => null);
      if (object(denial) && denial.code === 'DEPLOYMENT_DENIED' && typeof denial.error === 'string') {
        throw new DeploymentDeniedError(denial.error);
      }
    }
    if (!response.ok) throw httpFailure(response.status);
    if (streaming) return this.readSend(response, args, options.onUpdate!);
    const payload: unknown = await response.json();
    if (!object(payload) || payload.ok !== true || !('result' in payload)) {
      throw new Error(
        object(payload) && typeof payload.error === 'string' ? payload.error : 'Invalid Claw tool response',
      );
    }
    return normalizeClawToolResult(payload.result);
  }

  private async readSend(
    response: Response,
    args: Record<string, unknown>,
    onUpdate: ToolUpdate,
  ): Promise<ClawToolResult> {
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new Error('Claw did not return a session event stream; the send was not retried');
    }
    let text = '';
    const chunks: string[] = [];
    for await (const message of readSseEvents(response.body)) {
      const data: unknown = JSON.parse(message.data);
      if (message.event === 'error') {
        throw new Error(object(data) && typeof data.error === 'string' ? data.error : 'Claw session send failed');
      }
      if (message.event === 'result') {
        if (!object(data)) throw new Error('Invalid Claw session stream result; the send was not retried');
        return normalizeClawToolResult({ ...data, ...(args.stream === true ? { chunks } : {}) });
      }
      if (!object(data)) continue;
      let stream: TurnStreamEvent;
      if (message.event === 'text' && typeof data.text === 'string') {
        stream = { event: 'text', data: data as unknown as { text: string; source?: string } };
        if (!data.source) {
          chunks.push(data.text);
          text = (text + data.text).slice(-8000);
        }
      } else if (message.event === 'tool_use' || message.event === 'tool_result') {
        stream = { event: message.event, data: data as unknown as TurnStreamEvent['data'] } as TurnStreamEvent;
      } else continue;
      try {
        onUpdate({ content: [{ type: 'text', text }], details: { stream } });
      } catch {
        // A host's progress callback cannot fail or replay the running turn.
      }
    }
    throw new Error('Claw session stream ended before its result; the send may still be running and was not retried');
  }

  /** Remote sessions belong to the server, never to this MCP connection. */
  async stop(): Promise<void> {
    try {
      await this.connection;
    } catch {
      // A failed connection owns no runtime.
    }
    if (this.mode === 'closed') return;
    this.mode = 'closed';
    await this.local?.stop();
    this.local = undefined;
    this.remote = undefined;
  }
}

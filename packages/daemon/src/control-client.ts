/** CLI side of the local control endpoint (`wandr pair|devices|revoke`). */
import type { MachineInfo, ModInfo, UnlinkResult } from '@wandr/protocol';
import type { PublicDevice } from './auth/devices.ts';
import type { DelegateState } from './machines/delegate.ts';
import { statePaths } from './config.ts';
import type { ControlFile, PairCode } from './daemon.ts';
import { readJson } from './util/files.ts';
import { isRecord } from './util/guards.ts';

function isPublicDevice(v: unknown): v is PublicDevice {
  return (
    isRecord(v) &&
    typeof v['id'] === 'string' &&
    typeof v['name'] === 'string' &&
    typeof v['createdAt'] === 'number' &&
    typeof v['lastSeenAt'] === 'number' &&
    typeof v['push'] === 'number' &&
    (v['parent'] === undefined || typeof v['parent'] === 'string')
  );
}

/**
 * How long a delegated task's `wait` may wait, in seconds: 0 to 90, 60 when
 * not given (the MCP tool, the control endpoint and Delegation all hold to it).
 */
export function waitSeconds(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, 0), 90) : 60;
}

const DELEGATE_STATES: readonly DelegateState[] = ['running', 'needs-you', 'offline', 'done', 'failed'];

async function controlFile(home: string): Promise<ControlFile | undefined> {
  const v = await readJson(statePaths(home).control);
  if (typeof v !== 'object' || v === null) return undefined;
  const c = v as Partial<ControlFile>;
  return typeof c.port === 'number' && typeof c.token === 'string' && typeof c.pid === 'number'
    ? { port: c.port, token: c.token, pid: c.pid }
    : undefined;
}

/** Pid of a daemon that holds this state dir and is still alive (it may not answer yet). */
export async function liveDaemonPid(home: string): Promise<number | undefined> {
  const file = await controlFile(home);
  if (file === undefined || file.pid === process.pid) return undefined;
  try {
    process.kill(file.pid, 0);
    return file.pid;
  } catch (err) {
    return isRecord(err) && err['code'] === 'EPERM' ? file.pid : undefined;
  }
}

export class ControlClient {
  private constructor(private readonly file: ControlFile) {}

  /** Connect to the running daemon, or undefined if none is running. */
  static async connect(home: string): Promise<ControlClient | undefined> {
    const file = await controlFile(home);
    if (file === undefined) return undefined;
    const client = new ControlClient(file);
    try {
      await client.call('GET', '/_control/status');
      return client;
    } catch {
      return undefined;
    }
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    timeoutMs = 3000,
  ): Promise<unknown> {
    const res = await fetch(`http://127.0.0.1:${this.file.port}${path}`, {
      method,
      headers: { 'x-wandr-control': this.file.token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`daemon answered ${res.status}`);
    return res.json();
  }

  async pair(): Promise<PairCode> {
    const r = await this.call('POST', '/_control/pair');
    if (!isRecord(r) || typeof r['code'] !== 'string' || typeof r['pairUrl'] !== 'string') {
      throw new Error('unexpected answer from the daemon');
    }
    return { code: r['code'], pairUrl: r['pairUrl'], expiresAt: Number(r['expiresAt']) };
  }

  async devices(): Promise<PublicDevice[]> {
    const r = await this.call('GET', '/_control/devices');
    const list: unknown = isRecord(r) ? r['devices'] : undefined;
    return Array.isArray(list) ? list.filter(isPublicDevice) : [];
  }

  /** The mods, as the daemon runs them. */
  async mods(): Promise<ModInfo[]> {
    const r = await this.call('GET', '/_control/mods');
    const list: unknown = isRecord(r) ? r['mods'] : undefined;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the daemon's own answer
    return Array.isArray(list) ? (list as ModInfo[]) : [];
  }

  /**
   * Has the daemon load the mods again (after `wandr mod …` changed them); the
   * mods as they are then. `retry`: a mod that failed, to try again.
   */
  async reloadMods(retry?: string): Promise<ModInfo[]> {
    const r = await this.call('POST', '/_control/mods/reload', retry === undefined ? {} : { retry }, 60_000);
    const list: unknown = isRecord(r) ? r['mods'] : undefined;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the daemon's own answer
    return Array.isArray(list) ? (list as ModInfo[]) : [];
  }

  /** The computers linked to this one. */
  async machines(): Promise<MachineInfo[]> {
    const r = await this.call('GET', '/_control/machines');
    const list: unknown = isRecord(r) ? r['machines'] : undefined;
    return Array.isArray(list) ? list.filter(isMachine) : [];
  }

  /** Links the computer whose pairing link this is; fails with what went wrong. */
  async link(url: string): Promise<MachineInfo> {
    const r = await this.call('POST', '/_control/link', { url }, 30_000);
    const machine: unknown = isRecord(r) ? r['machine'] : undefined;
    if (isMachine(machine)) return machine;
    throw new Error(
      isRecord(r) && typeof r['error'] === 'string' ? r['error'] : 'the daemon did not link it',
    );
  }

  /** Forgets a linked computer; the warning says how to revoke it there when it could not be signed out. */
  async unlink(id: string): Promise<UnlinkResult> {
    const r = await this.call('POST', '/_control/unlink', { id }, 15_000);
    if (!isRecord(r)) throw new Error('the daemon did not unlink it');
    if (typeof r['error'] === 'string') throw new Error(r['error']);
    return {
      signedOut: r['signedOut'] === true,
      ...(typeof r['warning'] === 'string' ? { warning: r['warning'] } : {}),
    };
  }

  // --- wandr's tools for agents (machines/mcp.ts)

  async agentMachines(): Promise<Array<{ id: string; name: string; online: boolean; here: boolean }>> {
    const r = await this.call('GET', '/_control/agent/machines');
    const list: unknown = isRecord(r) ? r['machines'] : undefined;
    return (Array.isArray(list) ? list : []).flatMap((m) =>
      isRecord(m) && typeof m['id'] === 'string' && typeof m['name'] === 'string'
        ? [{ id: m['id'], name: m['name'], online: m['online'] === true, here: m['here'] === true }]
        : [],
    );
  }

  async delegate(req: {
    from: string;
    task: string;
    machine?: string;
    cwd?: string;
    agent?: string;
  }): Promise<{ chat: string }> {
    const r = await this.call('POST', '/_control/agent/delegate', req, 60_000);
    if (isRecord(r) && typeof r['chat'] === 'string') return { chat: r['chat'] };
    throw new Error(isRecord(r) && typeof r['error'] === 'string' ? r['error'] : 'wandr did not start it');
  }

  /** How a delegated chat is doing; waits up to `seconds` (see waitSeconds) for it to finish. */
  async waitDelegated(
    chat: string,
    seconds: unknown,
  ): Promise<{ state: DelegateState; answer?: string; error?: string }> {
    const wait = waitSeconds(seconds);
    const r = await this.call('POST', '/_control/agent/wait', { chat, seconds: wait }, (wait + 30) * 1000);
    if (!isRecord(r)) throw new Error('wandr did not answer');
    if (typeof r['error'] === 'string' && typeof r['state'] !== 'string') throw new Error(r['error']);
    return {
      state: DELEGATE_STATES.find((s) => s === r['state']) ?? 'failed',
      ...(typeof r['answer'] === 'string' ? { answer: r['answer'] } : {}),
      ...(typeof r['error'] === 'string' ? { error: r['error'] } : {}),
    };
  }

  /** The revoked device and the devices paired through it, or null if none matches. */
  async revoke(id: string): Promise<{ revoked: PublicDevice; also: PublicDevice[] } | null> {
    const r = await this.call('POST', '/_control/revoke', { id });
    const revoked: unknown = isRecord(r) ? r['revoked'] : undefined;
    const also: unknown = isRecord(r) ? r['also'] : undefined;
    if (!isPublicDevice(revoked)) return null;
    return { revoked, also: Array.isArray(also) ? also.filter(isPublicDevice) : [] };
  }
}

function isMachine(v: unknown): v is MachineInfo {
  return (
    isRecord(v) &&
    typeof v['id'] === 'string' &&
    typeof v['name'] === 'string' &&
    typeof v['online'] === 'boolean'
  );
}

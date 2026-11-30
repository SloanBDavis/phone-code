import type { ConnectionInfo, HostInfo } from '@wandr/protocol';
import { client } from './client';
import { conn, type ConnState, host } from './state';
import { creds } from './storage';

export interface Connection extends ConnectionInfo {
  /** What it is, in plain words. */
  label: string;
}

const LABELS: Record<ConnectionInfo['mode'], string> = {
  tailscale: 'Private connection through Tailscale',
  tunnel: 'Public https tunnel',
  url: 'Your own https address',
  lan: 'Plain http on your network',
  local: 'This computer only',
};

/**
 * How this phone reaches the host. Daemons that report it say so in
 * `HostInfo.connection`; for older ones it is inferred from the page address.
 */
export function connectionOf(h: HostInfo | null | undefined): Connection {
  const c = h?.connection ?? infer();
  return { ...c, label: LABELS[c.mode] };
}

function infer(): ConnectionInfo {
  const hostname = location.hostname;
  const secure = window.isSecureContext;
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]')
    return { mode: 'local', secure };
  if (hostname.endsWith('.ts.net')) return { mode: 'tailscale', secure };
  if (hostname.endsWith('.trycloudflare.com')) return { mode: 'tunnel', secure };
  return secure ? { mode: 'url', secure } : { mode: 'lan', secure };
}

/** The computer's name, also before it has said so itself. */
export const hostName = (): string => host.value?.name ?? creds.value?.host.name ?? 'your computer';

const AWAY: Partial<Record<ConnState['status'], string>> = {
  offline: 'Offline',
  unauthorized: 'Unpaired',
  unreachable: 'Unreachable',
  outdated: 'Outdated',
  reconnecting: 'Reconnecting…',
};

/** The connection in a word or two, while it is not open. */
export const awayLabel = (status: ConnState['status']): string => AWAY[status] ?? 'Connecting…';

/**
 * Why nothing loads, once it is more than a moment of connecting, and what to do
 * about it. Null while the app is connected or still has reason to expect it soon.
 */
export function awayNote(): { text: string; action: string; run: () => void } | null {
  const status = conn.value.status;
  const retry = { action: 'Retry', run: () => client.retryNow() };
  if (status === 'unreachable')
    return {
      text: `Could not reach ${hostName()}. It may be asleep, or wandr is not running on it.`,
      ...retry,
    };
  if (status === 'offline') return { text: 'Offline. wandr reconnects when the network is back.', ...retry };
  if (status === 'outdated')
    return {
      text: `wandr on ${hostName()} was updated. Reload to get the app that goes with it.`,
      action: 'Reload',
      run: () => location.reload(),
    };
  return null;
}

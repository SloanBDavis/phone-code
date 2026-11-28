/**
 * What the page can ask the Mac app it runs in for (apple/PhoneCode/Mac/WebShell.swift),
 * and its answers. Outside the Mac app (a phone, a browser) there is no `phonecode`
 * message handler, and none of this shows.
 */
import { isRecord, isString } from './guards';

declare global {
  interface Window {
    webkit?: { messageHandlers?: { phonecode?: { postMessage: (message: unknown) => unknown } } };
    /** Set by the Mac app: phone-code runs on this Mac (the app can pair phones with it). */
    __phonecodeLocal?: boolean;
    __phonecodeShell?: string;
  }
}

const handler = () => window.webkit?.messageHandlers?.phonecode;

/** Inside the Mac app (one that answers: 0.5.4 and later). */
export const inMacApp = (): boolean => window['__phonecodeShell'] === 'mac' && handler() !== undefined;

/**
 * Inside the Mac app, with phone-code running on this Mac: it can pair a phone. (An older
 * app adds its handler only then, and does not say.)
 */
export const canPairPhone = (): boolean => handler() !== undefined && window['__phonecodeLocal'] !== false;

/** The Mac app shows the QR code a phone scans (its own sheet, over the page). */
export function pairPhone(): void {
  void ask({ type: 'pairPhone' }).catch(() => undefined);
}

/**
 * A request to the Mac app and its answer. Undefined from an app that does not answer
 * (before 0.5.4); an error the app gives is thrown.
 */
async function ask(message: { type: string } & Record<string, unknown>): Promise<unknown> {
  const h = handler();
  if (!h) return undefined;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a WebKit message handler, not a window
  const r: unknown = h.postMessage(message);
  return r instanceof Promise ? ((await r) as unknown) : undefined;
}

/** A device paired with this Mac's phone-code. */
export interface PairedDevice {
  id: string;
  name: string;
  /** ms */
  lastSeenAt: number;
  createdAt: number;
  /** This Mac app itself. */
  current: boolean;
}

function isDevice(x: unknown): x is PairedDevice {
  return isRecord(x) && isString(x['id']) && isString(x['name']) && typeof x['lastSeenAt'] === 'number';
}

/** The devices paired with phone-code on this Mac, most recently seen first. */
export async function pairedDevices(): Promise<PairedDevice[] | undefined> {
  const r = await ask({ type: 'devices' });
  return Array.isArray(r) ? r.filter(isDevice) : undefined;
}

/** Signs a device out (and any paired through it). */
export const revokeDevice = (id: string): Promise<unknown> => ask({ type: 'revokeDevice', id });

/** The Mac app's version and its updates. */
export interface AppUpdate {
  current: string;
  /** A release build, which replaces itself; one built from source shows the release instead. */
  selfUpdating: boolean;
  state: 'idle' | 'checking' | 'upToDate' | 'available' | 'installing' | 'failed';
  version?: string;
  message?: string;
}

const STATES: readonly AppUpdate['state'][] = [
  'idle',
  'checking',
  'upToDate',
  'available',
  'installing',
  'failed',
];

function asUpdate(x: unknown): AppUpdate | undefined {
  if (!isRecord(x) || !isString(x['current'])) return undefined;
  const state = STATES.find((s) => s === x['state']) ?? 'idle';
  return {
    current: x['current'],
    selfUpdating: x['selfUpdating'] === true,
    state,
    ...(isString(x['version']) ? { version: x['version'] } : {}),
    ...(isString(x['message']) ? { message: x['message'] } : {}),
  };
}

export const appUpdate = async (): Promise<AppUpdate | undefined> => asUpdate(await ask({ type: 'update' }));
export const checkForUpdates = async (): Promise<AppUpdate | undefined> =>
  asUpdate(await ask({ type: 'checkForUpdates' }));
/** Downloads the new version, quits and opens it (a release build). */
export const installUpdate = async (): Promise<AppUpdate | undefined> =>
  asUpdate(await ask({ type: 'installUpdate' }));

/**
 * Who may load a preview. The app's requests carry the device token in a
 * header, but a frame cannot. So a paired device asks for a ticket over its
 * socket (`preview.open`), loads the preview once with it, and the daemon
 * trades it for a cookie:
 *
 * - A ticket is random (256 bits), works once, for one port, for a minute.
 * - The cookie is HttpOnly, SameSite=Strict, Secure over https, and scoped to
 *   `/p/<port>/`: other pages of the app, other ports and other sites never
 *   send it. Its value names the device and the port, expires, and is signed
 *   with a key that lives only in this daemon's memory (a restart ends every
 *   preview; opening it again from the app mints a new one).
 * - Every request checks the signature, the port and that the device is still
 *   paired, so revoking a device ends its previews at once.
 */
import { timingSafeEqual } from 'node:crypto';

export const TICKET_PARAM = 'wandr_preview';
export const COOKIE_NAME = 'wandr_preview';
const TICKET_TTL_MS = 60_000;
const MAX_TICKETS = 64;
/** How long a preview keeps working without being opened again from the app. */
export const COOKIE_TTL_S = 8 * 3600;

interface Ticket {
  deviceId: string;
  port: number;
  expiresAt: number;
}

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

export class PreviewAuth {
  private readonly tickets = new Map<string, Ticket>();
  private readonly key = crypto.getRandomValues(new Uint8Array(32));

  constructor(
    /** Is this device still paired? */
    private readonly paired: (deviceId: string) => boolean,
    private readonly now: () => number = Date.now,
  ) {}

  /** A single-use ticket for `deviceId` to open `port`. */
  mint(deviceId: string, port: number): { ticket: string; expiresAt: number } {
    const now = this.now();
    for (const [t, v] of this.tickets) if (v.expiresAt <= now) this.tickets.delete(t);
    // A bounded few wait to be spent; asking for more drops the oldest (they live a minute anyway).
    while (this.tickets.size >= MAX_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest === undefined) break;
      this.tickets.delete(oldest);
    }
    const ticket = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const expiresAt = now + TICKET_TTL_MS;
    this.tickets.set(ticket, { deviceId, port, expiresAt });
    return { ticket, expiresAt };
  }

  /** Spends a ticket for `port`: the device it was minted for, or undefined. */
  redeem(ticket: string, port: number): string | undefined {
    const t = this.tickets.get(ticket);
    if (t === undefined) return undefined;
    this.tickets.delete(ticket);
    if (t.port !== port || t.expiresAt <= this.now() || !this.paired(t.deviceId)) return undefined;
    return t.deviceId;
  }

  private sign(payload: string): string {
    return new Bun.CryptoHasher('sha256', this.key).update(payload).digest('base64url');
  }

  /** The cookie's value for a device and port: `<device>.<port>.<expiry s>.<signature>`. */
  cookieValue(deviceId: string, port: number): string {
    const exp = Math.floor(this.now() / 1000) + COOKIE_TTL_S;
    const payload = `${deviceId}.${port}.${exp}`;
    return `${payload}.${this.sign(payload)}`;
  }

  /** The device a cookie value stands for on `port`, if it is genuine, current and still paired. */
  verify(value: string, port: number): string | undefined {
    const parts = value.split('.');
    if (parts.length !== 4) return undefined;
    const [deviceId = '', p = '', exp = '', mac = ''] = parts;
    const expected = Buffer.from(this.sign(`${deviceId}.${p}.${exp}`));
    const given = Buffer.from(mac);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    if (Number(p) !== port || !(Number(exp) * 1000 > this.now())) return undefined;
    return this.paired(deviceId) ? deviceId : undefined;
  }

  /** The Set-Cookie header for a preview of `port`. */
  setCookie(deviceId: string, port: number, secure: boolean): string {
    return [
      `${COOKIE_NAME}=${this.cookieValue(deviceId, port)}`,
      `Path=/p/${port}/`,
      `Max-Age=${COOKIE_TTL_S}`,
      'HttpOnly',
      'SameSite=Strict',
      ...(secure ? ['Secure'] : []),
    ].join('; ');
  }
}

/** The value of one cookie in a Cookie header. */
export function cookieFrom(header: string | null, name: string): string | undefined {
  if (header === null) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** A Cookie header without one cookie (the upstream server never sees the preview cookie). */
export function withoutCookie(header: string | null, name: string): string | undefined {
  if (header === null) return undefined;
  const rest = header
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p !== '' && p.slice(0, Math.max(0, p.indexOf('='))).trim() !== name);
  return rest.length === 0 ? undefined : rest.join('; ');
}

import { describe, expect, test } from 'bun:test';
import { COOKIE_TTL_S, cookieFrom, PreviewAuth, withoutCookie } from './auth.ts';

/** An auth with a clock the test moves, and a set of paired devices. */
function setup(): { auth: PreviewAuth; paired: Set<string>; clock: { now: number } } {
  const paired = new Set(['dev1', 'dev2']);
  const clock = { now: 1_000_000 };
  return {
    auth: new PreviewAuth(
      (id) => paired.has(id),
      () => clock.now,
    ),
    paired,
    clock,
  };
}

describe('tickets', () => {
  test('work once, for their port, for a minute', () => {
    const { auth, clock } = setup();
    const a = auth.mint('dev1', 5173);
    expect(a.ticket).toMatch(/^[\w-]{43}$/);
    expect(a.expiresAt).toBe(clock.now + 60_000);
    expect(auth.redeem(a.ticket, 5173)).toBe('dev1');
    expect(auth.redeem(a.ticket, 5173)).toBeUndefined();

    const b = auth.mint('dev1', 5173);
    // Another port spends it without opening anything.
    expect(auth.redeem(b.ticket, 3000)).toBeUndefined();
    expect(auth.redeem(b.ticket, 5173)).toBeUndefined();

    const c = auth.mint('dev2', 5173);
    clock.now += 60_000;
    expect(auth.redeem(c.ticket, 5173)).toBeUndefined();
    expect(auth.redeem('made-up', 5173)).toBeUndefined();
  });

  test('a revoked device cannot spend its tickets', () => {
    const { auth, paired } = setup();
    const t = auth.mint('dev1', 5173);
    paired.delete('dev1');
    expect(auth.redeem(t.ticket, 5173)).toBeUndefined();
  });

  test('at most 64 wait to be spent: the oldest go first', () => {
    const { auth } = setup();
    const first = auth.mint('dev1', 1);
    for (let i = 0; i < 64; i++) auth.mint('dev1', 2);
    expect(auth.redeem(first.ticket, 1)).toBeUndefined();
  });
});

describe('cookies', () => {
  test('stand for the device on their port until they expire', () => {
    const { auth, clock } = setup();
    const value = auth.cookieValue('dev1', 5173);
    expect(auth.verify(value, 5173)).toBe('dev1');
    expect(auth.verify(value, 5174)).toBeUndefined();
    clock.now += COOKIE_TTL_S * 1000;
    expect(auth.verify(value, 5173)).toBeUndefined();
  });

  test('stop working when the device is revoked', () => {
    const { auth, paired } = setup();
    const value = auth.cookieValue('dev1', 5173);
    paired.delete('dev1');
    expect(auth.verify(value, 5173)).toBeUndefined();
  });

  test('cannot be edited or forged, or carried to another daemon', () => {
    const { auth } = setup();
    const value = auth.cookieValue('dev1', 5173);
    const [device, port, exp, mac] = value.split('.');
    expect(auth.verify(`dev2.${port}.${exp}.${mac}`, 5173)).toBeUndefined();
    expect(auth.verify(`${device}.3000.${exp}.${mac}`, 3000)).toBeUndefined();
    expect(auth.verify(`${device}.${port}.${Number(exp) + 999_999}.${mac}`, 5173)).toBeUndefined();
    expect(auth.verify(`${device}.${port}.${exp}.x${mac?.slice(1)}`, 5173)).toBeUndefined();
    expect(auth.verify('', 5173)).toBeUndefined();
    expect(auth.verify('a.b.c', 5173)).toBeUndefined();
    expect(setup().auth.verify(value, 5173)).toBeUndefined();
  });

  test('Set-Cookie: HttpOnly, SameSite=Strict, the port’s path, Secure over https', () => {
    const { auth } = setup();
    const plain = auth.setCookie('dev1', 5173, false);
    expect(plain).toMatch(/^wandr_preview=dev1\.5173\.\d+\.[\w-]+; /);
    expect(plain).toContain('; Path=/p/5173/;');
    expect(plain).toContain('; HttpOnly; SameSite=Strict');
    expect(plain).not.toContain('Secure');
    expect(auth.setCookie('dev1', 5173, true)).toEndWith('; Secure');
  });
});

test('cookieFrom and withoutCookie', () => {
  const header = 'theme=dark; wandr_preview=v.1.2.s; sid=abc';
  expect(cookieFrom(header, 'wandr_preview')).toBe('v.1.2.s');
  expect(cookieFrom(header, 'nope')).toBeUndefined();
  expect(cookieFrom(null, 'sid')).toBeUndefined();
  expect(withoutCookie(header, 'wandr_preview')).toBe('theme=dark; sid=abc');
  expect(withoutCookie('wandr_preview=x', 'wandr_preview')).toBeUndefined();
  expect(withoutCookie(null, 'x')).toBeUndefined();
});

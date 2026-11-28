/** Photos in the UI: attach several, remove one, upload with the message, view full screen. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import { newChat, send, shot, waitTurn } from '../lib/ui.ts';

// 8x8 PNGs: red and blue.
const RED = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC',
  'base64',
);
const BLUE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGOQi7qDFTEMLQkABzdVAUUsC+oAAAAASUVORK5CYII=',
  'base64',
);

/** A `w`×`h` PNG, a gradient (a screenshot-sized image). */
function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer): number => {
    let c = 0xffffffff;
    for (const x of b) c = (crcTable[(c ^ x) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const rows = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      rows[o] = (x * 255) / w;
      rows[o + 1] = (y * 255) / h;
      rows[o + 2] = 160;
    }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function claudeTranscript(home: string): string {
  const root = join(home, '.claude', 'projects');
  let out = '';
  for (const dir of readdirSync(root))
    for (const f of readdirSync(join(root, dir)))
      if (f.endsWith('.jsonl')) out += readFileSync(join(root, dir, f), 'utf8');
  return out;
}

/** A one-finger drag on the viewer, as pointer events. */
async function drag(phone: Phone, dx: number, dy: number): Promise<void> {
  const box = await phone.testId('image-viewer').boundingBox();
  if (!box) throw new Error('no viewer');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await phone.page.mouse.move(x, y);
  await phone.page.mouse.down();
  for (let i = 1; i <= 8; i++) await phone.page.mouse.move(x + (dx * i) / 8, y + (dy * i) / 8);
  await phone.page.mouse.up();
}

test('send several photos, see them in the bubble, view them full screen', async ({ phone, daemon }) => {
  await newChat(phone, 'claude');
  const file = phone.testId('composer-file');
  await file.setInputFiles([
    { name: 'red.png', mimeType: 'image/png', buffer: RED },
    { name: 'blue.png', mimeType: 'image/png', buffer: BLUE },
  ]);
  await expect(phone.testId('composer-att')).toHaveCount(2);
  await phone.testId('att-remove').first().click();
  await expect(phone.testId('composer-att')).toHaveCount(1);
  await file.setInputFiles({ name: 'red.png', mimeType: 'image/png', buffer: RED });
  await expect(phone.testId('composer-att')).toHaveCount(2);
  await shot(phone, 'photos-composer');
  await send(phone, 'what is in these photos');
  // The bubble shows them right away, and keeps them once the host stored them.
  const bubble = phone.testId('chat-item-user');
  await expect(bubble.locator('[data-testid="chat-image"] img')).toHaveCount(2);
  await waitTurn(phone, 1);
  await expect(bubble.locator('[data-testid="chat-image"].loaded')).toHaveCount(2);
  // The agent received image blocks.
  await expect.poll(() => claudeTranscript(daemon.userHome)).toContain('"type":"image"');

  // Full screen: swipe between, double-tap zoom, swipe down to close.
  await bubble.getByTestId('chat-image').first().click();
  const viewer = phone.testId('image-viewer');
  await expect(viewer).toBeVisible();
  await expect(phone.testId('viewer-count')).toHaveText('1 of 2');
  await expect(viewer.locator('.viewer-img').first()).toBeVisible();
  await shot(phone, 'viewer');
  await drag(phone, -220, 0);
  await expect(viewer).toHaveAttribute('data-index', '1');
  await expect(phone.testId('viewer-count')).toHaveText('2 of 2');
  // Past the last one: rubber band, stays.
  await drag(phone, -220, 0);
  await expect(viewer).toHaveAttribute('data-index', '1');
  const box = await viewer.boundingBox();
  if (!box) throw new Error('no viewer');
  await phone.page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await expect(viewer).toHaveAttribute('data-zoomed', 'true');
  await phone.page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  await expect(viewer).toHaveAttribute('data-zoomed', 'false');
  await expect(phone.testId('viewer-share')).toBeVisible();
  await drag(phone, 0, 260);
  await expect(viewer).toBeHidden();
});

test.describe('on a computer', () => {
  test.use({ phoneOptions: DESKTOP });

  test('the whole image on open, zoom by buttons, keys and ⌘-scroll, Copy and Save', async ({ phone }) => {
    await phone.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await newChat(phone, 'claude');
    await phone
      .testId('composer-file')
      .setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: png(1600, 1000) });
    await send(phone, 'look at this screenshot');
    await waitTurn(phone, 1);
    await phone.testId('chat-item-user').getByTestId('chat-image').first().click();
    const viewer = phone.testId('image-viewer');
    const img = viewer.locator('.viewer-img');
    await expect(img).toBeVisible();
    // All of it, inside the window and below the buttons, with room to spare.
    const v = await viewer.boundingBox();
    const i = await img.boundingBox();
    const bar = await phone.testId('viewer-close').boundingBox();
    if (!v || !i || !bar) throw new Error('no viewer');
    expect(i.y).toBeGreaterThan(bar.y + bar.height);
    expect(i.x).toBeGreaterThan(v.x + 20);
    expect(i.x + i.width).toBeLessThan(v.x + v.width - 20);
    expect(i.y + i.height).toBeLessThan(v.y + v.height - 20);
    expect(i.width / i.height).toBeCloseTo(1.6, 1);
    await shot(phone, 'viewer-desktop');

    // The zoom bar: in, the level shown, Fit to go back.
    const level = phone.testId('viewer-zoom-level');
    await expect(level).toHaveText('Fit');
    await phone.testId('viewer-zoom-in').click();
    await expect(level).toHaveText('150%');
    await expect(viewer).toHaveAttribute('data-zoomed', 'true');
    await level.click();
    await expect(level).toHaveText('Fit');
    // Keys: + and 0.
    await phone.page.keyboard.press('+');
    await expect(level).toHaveText('150%');
    await phone.page.keyboard.press('0');
    await expect(level).toHaveText('Fit');
    // ⌘/Ctrl-scroll (a trackpad's pinch, in Chrome) zooms where the pointer is.
    await phone.page.mouse.move(v.x + v.width / 2, v.y + v.height / 2);
    await phone.page.keyboard.down('Control');
    await phone.page.mouse.wheel(0, -120);
    await phone.page.keyboard.up('Control');
    await expect(viewer).toHaveAttribute('data-zoomed', 'true');
    await shot(phone, 'viewer-desktop-zoomed');
    await phone.page.keyboard.press('0');

    // Copy: the image itself, as a PNG.
    await phone.testId('viewer-copy').click();
    await expect(phone.page.getByText('Copied')).toBeVisible();
    const copied = await phone.page.evaluate(async () => {
      const items = await navigator.clipboard.read();
      const blob = await items[0]?.getType('image/png');
      if (!blob) return null;
      const bmp = await createImageBitmap(blob);
      return [bmp.width, bmp.height];
    });
    // As sent (photos are sized for the model: 1568 on the long side).
    expect(copied).toEqual([1568, 980]);
    // Save: the file, by its name.
    await expect(phone.testId('viewer-share')).toHaveAttribute('aria-label', 'Save');
    const [download] = await Promise.all([
      phone.page.waitForEvent('download'),
      phone.testId('viewer-share').click(),
    ]);
    // Its name as stored (sent photos are JPEG).
    expect(download.suggestedFilename()).toBe('shot.jpg');
  });
});

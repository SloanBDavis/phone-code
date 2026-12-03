/**
 * Tiles on a computer: the main area is split as the user drops chats from the
 * sidebar (lib/tiles.ts). Over a tile, near an edge, a chat splits it and takes that
 * half; in the middle, it takes the tile's place. Up to four tiles, a line per split.
 */
import { DESKTOP, expect, test, type Phone } from '../lib/fixtures.ts';
import type { Daemon } from '../lib/daemon.ts';
import { record, str } from '../lib/json.ts';
import { call } from '../lib/protocol.ts';
import { row, shot } from '../lib/ui.ts';
import { WsClient } from '../lib/ws.ts';

test.use({ phoneOptions: { ...DESKTOP, deviceScaleFactor: 1 } });

type Box = number[];
type Zone = 'left' | 'right' | 'top' | 'bottom' | 'center';

/** Chats made on the host, one per name, listed in the sidebar: their ids. */
async function chats(phone: Phone, daemon: Daemon, names: string[]): Promise<string[]> {
  const ws = await WsClient.connect(daemon, await daemon.pairToken());
  const tag = Date.now().toString(36);
  const ids: string[] = [];
  for (const name of names) {
    // oxlint-disable-next-line no-await-in-loop -- in order, so the sidebar lists them the same way every time
    const info = record(
      await call(ws, {
        t: 'session.create',
        params: { kind: 'agent', agent: 'claude', cwd: daemon.project, title: `${name} ${tag}` },
      }),
    );
    ids.push(str(info, 'id'));
  }
  for (const id of ids) await expect(row(phone, id)).toBeVisible(); // oxlint-disable-line no-await-in-loop
  return ids;
}

const rounded = (b: { x: number; y: number; width: number; height: number } | null): Box | null =>
  b && [b.x, b.y, b.width, b.height].map(Math.round);

/** A part of the main area (fractions of it), in points. */
async function areaPart(phone: Phone, x: number, y: number, w: number, h: number): Promise<Box> {
  const a = await phone.testId('panes').boundingBox();
  if (a === null) throw new Error('no main area');
  return [a.x + x * a.width, a.y + y * a.height, w * a.width, h * a.height].map(Math.round);
}

const panesOf = (phone: Phone): ReturnType<Phone['testId']> => phone.testId('pane');
const shows = (phone: Phone, i: number, id: string): ReturnType<Phone['page']['locator']> =>
  panesOf(phone).nth(i).locator(`[data-testid="screen-chat"][data-session-id="${id}"]`);

/** The tiles' places, in order. */
async function boxes(phone: Phone): Promise<Box[]> {
  const n = await panesOf(phone).count();
  return Promise.all(
    Array.from({ length: n }, async (_, i) => rounded(await panesOf(phone).nth(i).boundingBox()) ?? []),
  );
}

/** Where in a tile the pointer goes for each zone (fractions of the tile). */
const POINT: Record<Zone, [number, number]> = {
  left: [0.08, 0.5],
  right: [0.92, 0.5],
  top: [0.5, 0.08],
  bottom: [0.5, 0.92],
  center: [0.5, 0.5],
};

/**
 * Drags chat `id`'s row from the sidebar over tile `pane` at `zone` (a real drag), waits
 * for the highlight to show `want` (the zone it shows, the part of the area it covers),
 * and drops it there unless `drop` is false.
 */
async function drag(
  phone: Phone,
  id: string,
  pane: number,
  zone: Zone,
  want: { zone: Zone; box: Box },
  opts: { drop?: boolean; shots?: string } = {},
): Promise<void> {
  const from = await row(phone, id).boundingBox();
  const to = await panesOf(phone).nth(pane).boundingBox();
  if (from === null || to === null) throw new Error('no row or tile');
  const [fx, fy] = POINT[zone];
  await phone.page.mouse.move(from.x + 60, from.y + from.height / 2);
  await phone.page.mouse.down();
  await phone.page.mouse.move(to.x + fx * to.width, to.y + fy * to.height, { steps: 10 });
  const mark = phone.testId('pane-drop');
  await expect(mark).toHaveAttribute('data-zone', want.zone);
  await expect.poll(async () => rounded(await mark.boundingBox())).toEqual(want.box);
  if (opts.shots !== undefined) await bothThemes(phone, opts.shots);
  if (opts.drop === false) return;
  await phone.page.mouse.up();
  await expect(mark).toHaveCount(0);
}

async function bothThemes(phone: Phone, name: string): Promise<void> {
  await phone.page.emulateMedia({ colorScheme: 'light' });
  await shot(phone, `${name}-light`);
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone, `${name}-dark`);
  await phone.page.emulateMedia({ colorScheme: 'light' });
}

const reload = async (phone: Phone): Promise<void> => {
  await phone.page.reload();
  await expect(phone.testId('conn-state')).toHaveAttribute('data-status', 'open');
};

test('a chat dropped below a tile stacks the two; one dropped right of the lower one splits it', async ({
  phone,
  daemon,
}) => {
  const [a = '', b = '', c = ''] = await chats(phone, daemon, ['Above', 'Below', 'Beside']);
  const panes = panesOf(phone);
  await row(phone, a).click();
  await expect(shows(phone, 0, a)).toBeVisible();

  // Over the lower part of the only tile: its bottom half lights up, and the chat goes there.
  await drag(
    phone,
    b,
    0,
    'bottom',
    { zone: 'bottom', box: await areaPart(phone, 0, 0.5, 1, 0.5) },
    { shots: 'tiles-drop-below' },
  );
  await expect(panes).toHaveCount(2);
  await expect(phone.testId('panes')).toHaveAttribute('data-panes', '2');
  await expect(shows(phone, 0, a)).toBeVisible();
  await expect(shows(phone, 1, b)).toBeVisible();
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
  expect(await boxes(phone)).toEqual([
    await areaPart(phone, 0, 0, 1, 0.5),
    await areaPart(phone, 0, 0.5, 1, 0.5),
  ]);
  await expect(phone.testId('tile-divider')).toHaveCount(1);
  await expect(phone.testId('tile-divider')).toHaveClass(/\bh\b/);

  // Right of the lower tile: it splits side by side, the upper one stays as wide as the area.
  await drag(
    phone,
    c,
    1,
    'right',
    { zone: 'right', box: await areaPart(phone, 0.5, 0.5, 0.5, 0.5) },
    { shots: 'tiles-drop-right' },
  );
  await expect(panes).toHaveCount(3);
  await expect(shows(phone, 2, c)).toBeVisible();
  await expect(panes.nth(2)).toHaveAttribute('data-focused', 'true');
  const mixed = [
    await areaPart(phone, 0, 0, 1, 0.5),
    await areaPart(phone, 0, 0.5, 0.5, 0.5),
    await areaPart(phone, 0.5, 0.5, 0.5, 0.5),
  ];
  expect(await boxes(phone)).toEqual(mixed);
  await expect(phone.testId('tile-divider')).toHaveCount(2);
  await bothThemes(phone, 'tiles-mixed');

  // As it was after a reload.
  await reload(phone);
  await expect(panes).toHaveCount(3);
  await expect(shows(phone, 0, a)).toBeVisible();
  await expect(shows(phone, 1, b)).toBeVisible();
  await expect(shows(phone, 2, c)).toBeVisible();
  expect(await boxes(phone)).toEqual(mixed);
  await expect(panes.nth(2)).toHaveAttribute('data-focused', 'true');
});

test('in the middle of a tile a dropped chat takes its place; one already in a tile swaps with it', async ({
  phone,
  daemon,
}) => {
  const [a = '', b = '', c = ''] = await chats(phone, daemon, ['Left', 'Right', 'Instead']);
  const panes = panesOf(phone);
  await row(phone, a).click();
  await row(phone, b).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(2);

  await drag(
    phone,
    c,
    1,
    'center',
    { zone: 'center', box: await areaPart(phone, 0.5, 0, 0.5, 1) },
    { shots: 'tiles-drop-replace' },
  );
  await expect(panes).toHaveCount(2);
  await expect(shows(phone, 0, a)).toBeVisible();
  await expect(shows(phone, 1, c)).toBeVisible();
  await expect(phone.page.locator(`[data-testid="screen-chat"][data-session-id="${b}"]`)).toHaveCount(0);
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');

  // A chat that is already in a tile, dropped in the middle of another: the two swap.
  await drag(phone, a, 1, 'center', { zone: 'center', box: await areaPart(phone, 0.5, 0, 0.5, 1) });
  await expect(panes).toHaveCount(2);
  await expect(shows(phone, 0, c)).toBeVisible();
  await expect(shows(phone, 1, a)).toBeVisible();
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
});

test('Cmd-click and New chat beside split the focused tile; at four tiles a drop only replaces', async ({
  phone,
  daemon,
}) => {
  const [a = '', b = '', c = '', d = '', e = ''] = await chats(phone, daemon, ['A', 'B', 'C', 'D', 'E']);
  const panes = panesOf(phone);
  await row(phone, a).click();

  // Beside: on the right while the halves are wide enough, else under.
  await row(phone, b).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(2);
  expect(await boxes(phone)).toEqual([
    await areaPart(phone, 0, 0, 0.5, 1),
    await areaPart(phone, 0.5, 0, 0.5, 1),
  ]);
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
  await row(phone, c).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(3);
  await expect(shows(phone, 2, c)).toBeVisible();
  expect(await boxes(phone)).toEqual([
    await areaPart(phone, 0, 0, 0.5, 1),
    await areaPart(phone, 0.5, 0, 0.5, 0.5),
    await areaPart(phone, 0.5, 0.5, 0.5, 0.5),
  ]);

  // New chat beside the first tile: under it.
  await panes.nth(0).getByTestId('pane-split').click();
  await expect(panes).toHaveCount(4);
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
  await expect(panes.nth(1).getByTestId('screen-chat')).toHaveAttribute('data-draft', 'true');
  expect(await boxes(phone)).toEqual([
    await areaPart(phone, 0, 0, 0.5, 0.5),
    await areaPart(phone, 0, 0.5, 0.5, 0.5),
    await areaPart(phone, 0.5, 0, 0.5, 0.5),
    await areaPart(phone, 0.5, 0.5, 0.5, 0.5),
  ]);
  await expect(phone.testId('pane-split')).toHaveCount(0);

  // Four is as many as there are: near an edge too, a dropped chat takes the tile's place.
  await drag(
    phone,
    d,
    0,
    'left',
    { zone: 'center', box: await areaPart(phone, 0, 0, 0.5, 0.5) },
    { shots: 'tiles-drop-four' },
  );
  await expect(panes).toHaveCount(4);
  await expect(shows(phone, 0, d)).toBeVisible();
  await expect(panes.nth(0)).toHaveAttribute('data-focused', 'true');
  // A Cmd-click too: in the focused tile.
  await row(phone, e).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(4);
  await expect(shows(phone, 0, e)).toBeVisible();
});

test('a tile closed: the tile beside it takes its room', async ({ phone, daemon }) => {
  const [a = '', b = '', c = ''] = await chats(phone, daemon, ['Stays', 'Goes', 'Grows']);
  const panes = panesOf(phone);
  await row(phone, a).click();
  await row(phone, b).click({ modifiers: ['ControlOrMeta'] });
  await row(phone, c).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(3);

  // The upper right tile closed: the lower one has the whole right side, and the keyboard.
  await panes.nth(1).getByTestId('pane-close').click();
  await expect(panes).toHaveCount(2);
  await expect(shows(phone, 0, a)).toBeVisible();
  await expect(shows(phone, 1, c)).toBeVisible();
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
  expect(await boxes(phone)).toEqual([
    await areaPart(phone, 0, 0, 0.5, 1),
    await areaPart(phone, 0.5, 0, 0.5, 1),
  ]);
  await expect(phone.testId('tile-divider')).toHaveCount(1);

  await panes.nth(0).getByTestId('pane-close').click();
  await expect(panes).toHaveCount(1);
  await expect(shows(phone, 0, c)).toBeVisible();
  expect(await boxes(phone)).toEqual([await areaPart(phone, 0, 0, 1, 1)]);
  await expect(phone.testId('tile-divider')).toHaveCount(0);
});

test('the lines between tiles: dragged within the least sizes, kept, evened, moved by the keys', async ({
  phone,
  daemon,
}) => {
  const [a = '', b = '', c = ''] = await chats(phone, daemon, ['Tall', 'Top', 'Bottom']);
  const panes = panesOf(phone);
  await row(phone, a).click();
  await row(phone, b).click({ modifiers: ['ControlOrMeta'] });
  await row(phone, c).click({ modifiers: ['ControlOrMeta'] });
  await expect(panes).toHaveCount(3);
  const area = await areaPart(phone, 0, 0, 1, 1);
  const [ax = 0, ay = 0, aw = 0, ah = 0] = area;
  const across = phone.page.locator('[data-testid="tile-divider"][data-split="b"]');
  const down = phone.page.locator('[data-testid="tile-divider"][data-split="root"]');
  await expect(across).toHaveClass(/\bh\b/);
  await expect(down).toHaveClass(/\bv\b/);

  const dragLine = async (from: [number, number], to: [number, number]): Promise<void> => {
    await phone.page.mouse.move(...from);
    await phone.page.mouse.down();
    await phone.page.mouse.move(...to, { steps: 6 });
    await phone.page.mouse.up();
  };
  // The line across the right side, 100 down: the upper tile there taller.
  await dragLine([ax + aw * 0.75, ay + ah / 2], [ax + aw * 0.75, ay + ah / 2 + 100]);
  // The line down the middle, 80 left.
  await dragLine([ax + aw / 2, ay + ah / 4], [ax + aw / 2 - 80, ay + ah / 4]);
  const moved = [
    [ax, ay, aw / 2 - 80, ah],
    [ax + aw / 2 - 80, ay, aw / 2 + 80, ah / 2 + 100],
    [ax + aw / 2 - 80, ay + ah / 2 + 100, aw / 2 + 80, ah / 2 - 100],
  ].map((x) => x.map(Math.round));
  expect(await boxes(phone)).toEqual(moved);

  // Kept as a tree, each tile's chat at its leaf, and there after a reload.
  const kept = await phone.page.evaluate(() => JSON.parse(localStorage.getItem('pc.tiles') ?? 'null'));
  expect(kept).toMatchObject({
    tree: {
      split: 'x',
      a: `#/s/${a}`,
      b: { split: 'y', a: `#/s/${b}`, b: `#/s/${c}` },
    },
    focus: 2,
  });
  await reload(phone);
  await expect(panes).toHaveCount(3);
  expect(await boxes(phone)).toEqual(moved);

  // A double-click evens a line out.
  await down.dblclick();
  expect((await boxes(phone))[0]?.[2]).toBe(Math.round(aw / 2));
  // The arrow keys move it by 24 points, kept too.
  await across.focus();
  await phone.page.keyboard.press('ArrowUp');
  expect((await boxes(phone))[1]?.[3]).toBe(Math.round(ah / 2 + 100 - 24));
  await reload(phone);
  expect((await boxes(phone))[1]?.[3]).toBe(Math.round(ah / 2 + 100 - 24));

  // Never shorter or narrower than the least size of a tile.
  await dragLine([ax + aw * 0.75, ay + ah / 2 + 76], [ax + aw * 0.75, ay + ah - 2]);
  expect((await boxes(phone))[2]?.[3]).toBe(220);
  await dragLine([ax + aw / 2, ay + ah / 4], [ax + 4, ay + ah / 4]);
  expect((await boxes(phone))[0]?.[2]).toBe(300);
});

test('tiles put away and brought back from the sidebar keep a stacked layout and its line', async ({
  phone,
  daemon,
}) => {
  const [a = '', b = '', c = ''] = await chats(phone, daemon, ['Upper', 'Lower', 'Alone']);
  const panes = panesOf(phone);
  const mark = (id: string): ReturnType<Phone['page']['locator']> =>
    row(phone, id).getByTestId('session-split-mark');
  await row(phone, a).click();
  await drag(phone, b, 0, 'bottom', { zone: 'bottom', box: await areaPart(phone, 0, 0.5, 1, 0.5) });
  await expect(panes).toHaveCount(2);
  const [ax = 0, ay = 0, aw = 0, ah = 0] = await areaPart(phone, 0, 0, 1, 1);
  await phone.page.mouse.move(ax + aw / 2, ay + ah / 2);
  await phone.page.mouse.down();
  await phone.page.mouse.move(ax + aw / 2, ay + ah / 2 + 60, { steps: 6 });
  await phone.page.mouse.up();
  const stacked = [
    [ax, ay, aw, ah / 2 + 60],
    [ax, ay + ah / 2 + 60, aw, ah / 2 - 60],
  ].map((x) => x.map(Math.round));
  expect(await boxes(phone)).toEqual(stacked);

  // Another chat alone: the two are put away, and marked so, also after a reload.
  await row(phone, c).click();
  await expect(panes).toHaveCount(1);
  await expect(shows(phone, 0, c)).toBeVisible();
  await expect(mark(a)).toBeVisible();
  await expect(mark(b)).toBeVisible();
  await reload(phone);
  await expect(mark(a)).toBeVisible();
  await expect(mark(b)).toBeVisible();
  await expect(mark(c)).toHaveCount(0);

  // The lower one brings both back: stacked, the line where it was, the lower one focused.
  await row(phone, b).click();
  await expect(panes).toHaveCount(2);
  await expect(shows(phone, 0, a)).toBeVisible();
  await expect(shows(phone, 1, b)).toBeVisible();
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
  expect(await boxes(phone)).toEqual(stacked);
  await expect(phone.testId('session-split-mark')).toHaveCount(0);
  await expect(mark(c)).toHaveCount(0);
});

test('tiles kept by an earlier version are laid out as they were', async ({ phone, daemon }) => {
  const [a = '', b = '', c = '', d = '', e = ''] = await chats(phone, daemon, ['P', 'Q', 'R', 'S', 'T']);
  const panes = panesOf(phone);
  await phone.page.evaluate(
    ([p, q, r, s, t]) => {
      history.replaceState(null, '', '#/');
      localStorage.removeItem('pc.tiles');
      localStorage.setItem('pc.panes', JSON.stringify([`#/s/${p}`, `#/s/${q}`, `#/s/${r}`]));
      localStorage.setItem('pc.paneFocus', '1');
      localStorage.setItem('pc.tileSplits', JSON.stringify({ col: 0.6, row: 0.5, a: 1 / 3, b: 2 / 3 }));
      localStorage.setItem(
        'pc.savedSplit',
        JSON.stringify({ routes: [`#/s/${s}`, `#/s/${t}`], splits: { col: 0.4, row: 0.5, a: 0.3, b: 0.6 } }),
      );
    },
    [a, b, c, d, e],
  );
  await reload(phone);
  // Three in a window this wide: one tall on the left, two stacked on the right.
  await expect(panes).toHaveCount(3);
  await expect(shows(phone, 0, a)).toBeVisible();
  await expect(shows(phone, 1, b)).toBeVisible();
  await expect(shows(phone, 2, c)).toBeVisible();
  await expect(panes.nth(1)).toHaveAttribute('data-focused', 'true');
  expect(await boxes(phone)).toEqual([
    await areaPart(phone, 0, 0, 0.6, 1),
    await areaPart(phone, 0.6, 0, 0.4, 0.5),
    await areaPart(phone, 0.6, 0.5, 0.4, 0.5),
  ]);
  const left = await phone.page.evaluate(() =>
    ['pc.panes', 'pc.paneFocus', 'pc.tileSplits'].map((k) => localStorage.getItem(k)),
  );
  expect(left).toEqual([null, null, null]);

  // The tiles put away by it: side by side, as they were.
  await expect(row(phone, d).getByTestId('session-split-mark')).toBeVisible();
  await row(phone, e).click();
  await expect(panes).toHaveCount(2);
  await expect(shows(phone, 0, d)).toBeVisible();
  await expect(shows(phone, 1, e)).toBeVisible();
  expect(await boxes(phone)).toEqual([
    await areaPart(phone, 0, 0, 0.4, 1),
    await areaPart(phone, 0.4, 0, 0.6, 1),
  ]);
});

test('a row dragged to a tile does not go on sliding with the mouse after the drop', async ({
  phone,
  daemon,
}) => {
  const [a = '', b = ''] = await chats(phone, daemon, ['Here', 'Dragged']);
  await row(phone, a).click();
  const from = await row(phone, b).boundingBox();
  const to = await panesOf(phone).nth(0).boundingBox();
  if (from === null || to === null) throw new Error('no row or tile');
  const y = from.y + from.height / 2;

  // The events of a drag in the browser itself: the row pressed and moved sideways (a swipe
  // begins), then the drag takes over; it is dropped on the right of the tile, and the
  // browser sends no release of the mouse after that.
  await phone.page.evaluate(
    ({ id, x0, y0, tx, ty }) => {
      const el = document.querySelector(`[data-testid="session-row"][data-session-id="${id}"]`);
      const area = document.querySelector('[data-testid="panes"]');
      if (!el || !area) throw new Error('no row or main area');
      const pointer = (type: string, x: number): PointerEvent =>
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: type === 'pointerdown' ? 0 : -1,
          buttons: 1,
          clientX: x,
          clientY: y0,
        });
      el.dispatchEvent(pointer('pointerdown', x0));
      for (const dx of [12, 30, 60]) el.dispatchEvent(pointer('pointermove', x0 + dx));
      const dataTransfer = new DataTransfer();
      const dragEvent = (type: string, at: number, down: number): DragEvent =>
        new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer, clientX: at, clientY: down });
      el.dispatchEvent(dragEvent('dragstart', x0 + 60, y0));
      area.dispatchEvent(dragEvent('dragenter', tx, ty));
      area.dispatchEvent(dragEvent('dragover', tx, ty));
      area.dispatchEvent(dragEvent('drop', tx, ty));
      el.dispatchEvent(dragEvent('dragend', tx, ty));
    },
    { id: b, x0: from.x + 60, y0: y, tx: to.x + to.width * 0.92, ty: to.y + to.height / 2 },
  );
  await expect(panesOf(phone)).toHaveCount(2);
  await expect(shows(phone, 1, b)).toBeVisible();

  // The mouse over the row again, its button up, moving left and right: the row stays put.
  const content = row(phone, b).locator('xpath=ancestor::div[contains(@class,"swipe-content")]');
  const shift = async (): Promise<string> =>
    content.evaluate((el) => (el instanceof HTMLElement ? el.style.transform : 'none'));
  for (const x of [from.x + from.width - 10, from.x + 40, from.x + from.width - 30, from.x + 10]) {
    await phone.page.mouse.move(x, y, { steps: 6 }); // oxlint-disable-line no-await-in-loop
    expect(await shift()).toBe(''); // oxlint-disable-line no-await-in-loop
  }
  await expect.poll(async () => content.evaluate((el) => getComputedStyle(el).transform)).toBe('none');
});

/**
 * The transcript around a turn: a sign that something is happening from the moment a
 * message is sent, the steps folding into one line while the agent works and after, and
 * the way back to the bottom when the reader has scrolled up.
 */
import { expect, test } from '../lib/fixtures.ts';
import { newChat, readWhileWriting, scrollbarUp, send, shot, waitTurn } from '../lib/ui.ts';

test('a turn with many steps folds into one line, live and once done, and opens on a click', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  await send(phone, 'busy work please');

  // Sent: something is happening before the agent's first word.
  await expect(phone.testId('working')).toBeVisible();

  // A few steps in, they are one line that says what is going on now and counts them; what the
  // agent says on the way stays in view, and the steps after it fold into a line of their own.
  const work = phone.testId('chat-work');
  await expect(work.last()).toHaveAttribute('data-live', 'true', { timeout: 15_000 });
  const head = work.last().getByTestId('work-toggle');
  await expect(head).toContainText(/Reading|Working/);
  await expect(head).toContainText(/\d steps?/);
  await expect(phone.testId('chat-item-text').first()).toContainText('On it');
  // The steps themselves are not in the way; the line already says the agent is at work.
  await expect(phone.testId('chat-item-tool')).toHaveCount(0);
  await expect(phone.testId('working')).toHaveCount(0);
  await shot(phone, 'work-live');

  // Open while it runs: every step so far, and the ones that follow join them.
  await head.click();
  await expect(work.last().getByTestId('work-body')).toBeVisible();
  await expect(phone.testId('chat-item-tool').first()).toBeVisible();
  await head.click();
  await expect(phone.testId('chat-item-tool')).toHaveCount(0);

  // Done: what it said, each stretch of steps as a line saying how long and how much, the answer.
  await waitTurn(phone, 1, 'completed', { folded: true });
  await expect(work).toHaveCount(2);
  await expect(work.nth(0)).toHaveAttribute('data-live', 'false');
  await expect(work.nth(1)).toHaveAttribute('data-live', 'false');
  await expect(work.nth(0).getByTestId('work-toggle')).toContainText(/^Worked/);
  await expect(work.nth(0).getByTestId('work-toggle')).toContainText('3 steps');
  await expect(work.nth(1).getByTestId('work-toggle')).toContainText('3 steps');
  await expect(phone.testId('chat-item-text')).toHaveText([
    'On it: I will read through the project first.',
    'Half way through.',
    'All six parts are in order.',
  ]);
  await expect(phone.testId('working')).toHaveCount(0);
  await shot(phone, 'work-done');

  // A click shows a stretch's steps.
  await work.nth(0).getByTestId('work-toggle').click();
  await work.nth(1).getByTestId('work-toggle').click();
  await expect(phone.testId('chat-item-tool')).toHaveCount(6);
  await shot(phone, 'work-open');
});

test('a turn with a step or two shows them as they are', async ({ phone }) => {
  await newChat(phone, 'claude');
  await send(phone, 'screenshot');
  await waitTurn(phone, 1, 'completed', { folded: true });
  await expect(phone.testId('chat-work')).toHaveCount(0);
  await expect(phone.testId('chat-item-tool')).toHaveCount(1);
});

test('scrolled up, a button goes back to the latest message', async ({ phone }) => {
  // A short window, so one answer is more than a screen.
  await phone.page.setViewportSize({ width: 390, height: 420 });
  await newChat(phone, 'claude');
  await send(phone, 'a long answer');
  await waitTurn(phone, 1);
  const jump = phone.testId('jump-latest');
  const scroller = phone.page.locator('.chat-scroll');
  const fromBottom = (): Promise<number> =>
    scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

  expect(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(300);
  // At the bottom there is nothing to go back to.
  await expect(jump).not.toHaveClass(/\bshow\b/);
  // Nothing new arrives; scrolling up alone brings the button.
  await scroller.evaluate((el) => el.scrollTo({ top: 0 }));
  await expect(jump).toHaveClass(/\bshow\b/);
  await shot(phone, 'jump-latest');
  await jump.click();
  await expect.poll(fromBottom).toBeLessThan(4);
  await expect(jump).not.toHaveClass(/\bshow\b/);
});

test('a sub-agent at work is named above the composer, with what it is doing, and opens to watch', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  await send(phone, 'slow agent please');
  const chip = phone.testId('running-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip).toContainText('Inspect the repo');
  // How far it is and what it is running right now.
  await expect(phone.testId('running-steps')).toHaveText('Running ls · 1 step');
  // In the chat, the same in one compact line: none of its steps spill into the thread.
  const card = phone.testId('chat-item-task');
  await expect(card.getByTestId('task-status')).toHaveText('Running ls · 1 step');
  await expect(card.locator('[data-testid="chat-item-tool"]')).toHaveCount(0);
  await shot(phone, 'agent-running');

  await chip.click();
  const sheet = phone.testId('watch-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('h2')).toHaveText('Inspect the repo');
  await expect(sheet.getByTestId('chat-item-task')).toHaveAttribute('data-status', 'running');
  await expect(sheet).toContainText('List the files and report back.');
  await expect(sheet.locator('[data-testid="chat-item-tool"][data-tool="Bash"]')).toHaveAttribute(
    'data-status',
    'running',
  );
  await shot(phone, 'agent-watch');
  // It finishes while watched: the card says so, and nothing is left running.
  await expect(sheet.getByTestId('chat-item-task')).toHaveAttribute('data-status', 'done', {
    timeout: 15_000,
  });
  await expect(sheet).toContainText('The repo has README.md, package.json and src.');
  await sheet.getByTestId('watch-close').click();
  await expect(sheet).toBeHidden();
  await expect(phone.testId('running-strip')).toHaveCount(0);
  await waitTurn(phone, 1);
});

test('a sub-agent in the background stays running after the turn, until the CLI says it is done', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  await send(phone, 'start a helper in the background');
  await waitTurn(phone, 1);
  // The call answered at once, and the turn is over: the helper still works.
  const card = phone.testId('transcript').getByTestId('chat-item-task');
  await expect(card).toHaveAttribute('data-status', 'running');
  await expect(phone.testId('running-chip')).toContainText('Count the files');
  await expect(card).not.toContainText('Async agent launched');
  await expect(card.getByTestId('task-status')).toHaveText('Running ls | wc -l · 1 step');
  await shot(phone, 'agent-background');
  // Done: the card says so, and the CLI's own turn telling the model shows as working, then ends.
  await expect(card).toHaveAttribute('data-status', 'done', { timeout: 15_000 });
  await expect(phone.testId('running-strip')).toHaveCount(0);
  await waitTurn(phone, 2);
  await expect(phone.testId('transcript')).toContainText('The helper counted 3 files.');
});

test('scrolling up while an answer streams: the view stays where the reader put it, and follows again at the end', async ({
  phone,
}) => {
  // A short window, so the answer soon runs past it.
  await phone.page.setViewportSize({ width: 390, height: 420 });
  await newChat(phone, 'claude');
  await send(phone, 'give me a long answer');
  const scroller = phone.page.locator('.chat-scroll');
  const text = phone.testId('chat-item-text').last();
  const dist = (): Promise<number> =>
    scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  const height = (): Promise<number> => scroller.evaluate((el) => el.scrollHeight);
  // Far enough in that the answer runs past the window: there is room to move up. (How many
  // words that takes depends on the fonts, so it is the room that is waited for.)
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight), { timeout: 15_000 })
    .toBeGreaterThan(60);
  await expect.poll(dist).toBeLessThan(4);
  // A small move up: not pulled back down as the text keeps coming.
  await scroller.hover();
  await phone.page.mouse.wheel(0, -30);
  await expect.poll(dist).toBeGreaterThan(20);
  const at = await scroller.evaluate((el) => el.scrollTop);
  const grown = await height();
  await expect.poll(height, { timeout: 15_000 }).toBeGreaterThan(grown + 40);
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - at)).toBeLessThan(2);
  // Back at the end: it follows the answer again.
  await phone.page.mouse.wheel(0, 5000);
  await expect.poll(dist).toBeLessThan(4);
  const back = await height();
  await expect.poll(height, { timeout: 15_000 }).toBeGreaterThan(back + 20);
  await expect.poll(dist).toBeLessThan(4);
  await waitTurn(phone, 1);
});

test('a Mermaid diagram is drawn, with its source a tap away; one Mermaid cannot read stays as its source', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  await send(phone, 'draw a diagram');
  await waitTurn(phone, 1);
  const blocks = phone.page.locator('[data-diagram]');
  await expect(blocks).toHaveCount(2);
  const good = blocks.nth(0);
  // Drawn: the boxes and their labels, not the source.
  await expect(good.locator('.diagram-view svg')).toBeVisible({ timeout: 15_000 });
  await expect(good.locator('.diagram-view')).toContainText('Phone');
  await expect(good.locator('.diagram-view')).toContainText('pairs with');
  await expect(good.locator('pre')).toBeHidden();
  await shot(phone, 'diagram');
  // Source shows the text it was drawn from, and back.
  await good.locator('[data-diagram-source]').click();
  await expect(good.locator('pre')).toBeVisible();
  await expect(good.locator('pre')).toContainText('flowchart LR');
  await expect(good.locator('.diagram-view')).toBeHidden();
  await good.locator('[data-diagram-source]').click();
  await expect(good.locator('.diagram-view svg')).toBeVisible();
  // Not a diagram: said so, and its text stays.
  const bad = blocks.nth(1);
  await expect(bad).toHaveAttribute('data-drawn', 'error');
  await expect(bad).toContainText('This diagram could not be drawn.');
  await expect(bad.locator('pre')).toContainText('this is not mermaid');
  await expect(bad.locator('[data-diagram-source]')).toBeHidden();
  // Nothing Mermaid leaves behind outside the chat (its error banner, scratch elements).
  await expect(phone.page.locator('body > [id^="ddiagram"], body > svg[id^="diagram"]')).toHaveCount(0);
});

test('what the agent says between its steps stays in view; the steps around it fold', async ({ phone }) => {
  await newChat(phone, 'claude');
  await send(phone, 'talk while working');
  await waitTurn(phone, 1, 'completed', { folded: true });
  const transcript = phone.testId('transcript');
  const work = transcript.getByTestId('chat-work');
  await expect(work).toHaveCount(2);
  await expect(work.nth(0)).toContainText('2 steps');
  await expect(work.nth(1)).toContainText('2 steps');
  await expect(transcript.getByTestId('chat-item-text')).toHaveText([
    'Halfway there: a.txt and b.txt look fine.',
    'All four files look fine.',
  ]);
  // In order: the first steps, what it said, the next steps, the answer.
  const order = await transcript.evaluate((el) =>
    [...el.querySelectorAll('[data-testid="chat-work"], [data-testid="chat-item-text"]')].map((x) =>
      x.getAttribute('data-testid'),
    ),
  );
  expect(order).toEqual(['chat-work', 'chat-item-text', 'chat-work', 'chat-item-text']);
  // Opening a stretch shows its steps.
  await work.nth(0).getByTestId('work-toggle').click();
  await expect(work.nth(0).getByTestId('work-body')).toContainText('a.txt');
});

test('while an answer streams, a reader scrolled up into it stays put, even as something above it grows', async ({
  phone,
}) => {
  await newChat(phone, 'claude');
  expect(await readWhileWriting(phone, 'wheel', 'Part 16', 'Part 24')).toBeLessThan(2);
  await waitTurn(phone, 1, 'completed', { folded: true });
  // Once it is done, its code is highlighted as usual.
  await expect(phone.testId('chat-item-text').last().locator('.code-block').first()).toBeVisible();
});

test('moved up by a scrollbar (no wheel, finger or key), the view is not pulled back down as text comes', async ({
  phone,
}) => {
  await phone.page.setViewportSize({ width: 390, height: 420 });
  await newChat(phone, 'claude');
  await send(phone, 'give me a long answer');
  const scroller = phone.page.locator('.chat-scroll');
  const top = (): Promise<number> => scroller.evaluate((el) => el.scrollTop);
  const height = (): Promise<number> => scroller.evaluate((el) => el.scrollHeight);
  const dist = (): Promise<number> =>
    scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  // Far enough in that the answer runs past the window by more than the move (how many
  // words that takes depends on the fonts), and followed to its end.
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight), { timeout: 15_000 })
    .toBeGreaterThan(160);
  await expect.poll(dist).toBeLessThan(4);
  // Up a little, the way the Mac app's scrollbar moves it: the page sees only the scroll.
  await scrollbarUp(phone, 120);
  const at = await top();
  expect(await dist()).toBeGreaterThan(100);
  // Lines more of the answer come in below; the view stays where the reader put it.
  const grown = await height();
  await expect.poll(height, { timeout: 15_000 }).toBeGreaterThan(grown + 60);
  expect(Math.abs((await top()) - at)).toBeLessThan(2);
});

test('a long piece of an answer that lands at once does not stop the view following it', async ({
  phone,
}) => {
  await phone.page.setViewportSize({ width: 390, height: 700 });
  await newChat(phone, 'claude');
  await send(phone, 'a structured report please');
  const text = phone.testId('chat-item-text').last();
  const scroller = phone.page.locator('.chat-scroll');
  const dist = (): Promise<number> =>
    scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(text).toContainText('Part 3', { timeout: 20_000 });
  await expect.poll(dist).toBeLessThan(4);
  // Followed, the view scrolls with each new line. With the next of those scrolls, 300px more
  // of the answer is there before the view could follow it (frames far apart on a busy
  // computer, a table or a code block drawn at once). The reader did nothing: it still follows.
  await scroller.evaluate((el) => {
    el.addEventListener(
      'scroll',
      () => {
        const piece = document.createElement('div');
        piece.style.height = '300px';
        document.querySelector('.transcript > .block:last-child')?.append(piece);
      },
      { once: true },
    );
  });
  await expect(text).toContainText('Part 8', { timeout: 20_000 });
  await expect.poll(dist).toBeLessThan(4);
  await waitTurn(phone, 1, 'completed', { folded: true });
});

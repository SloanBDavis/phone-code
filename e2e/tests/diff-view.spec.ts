/** The diff of a file change, as its card shows it. */
import { expect, test } from '../lib/fixtures.ts';
import { startChat } from '../lib/ui.ts';

test('a removed line that starts with -- (an SQL comment) is shown, and the end of the patch is not a line', async ({
  phone,
}) => {
  await startChat(phone, 'codex', 'tidy the sql comment');
  const diff = phone.testId('chat-item-permission').getByTestId('diff-view');
  // In the patch the removed line reads "--- drop the old index", like the header's "--- a/query.sql".
  // The file has two lines: the header is not one of them, nor what follows the last line end.
  await expect(diff.locator('tr:not(.d-hunk) .d-t')).toHaveText([
    '−-- drop the old index',
    '+-- keep the new index',
    ' DROP INDEX by_name;',
  ]);
  await expect(diff).not.toContainText('query.sql');
});

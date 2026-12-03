import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { FileText } from '@wandr/protocol';
import { findRepo } from './git/repo.ts';
import { UserError } from './util/errors.ts';

/** Web pages only: what the app previews. Nothing else on the computer is read this way. */
const PAGE = /\.(?:html?|svg)$/i;
const MAX_BYTES = 2 * 1024 * 1024;

/** `file.read`: a page the chat's agent wrote, read only inside the chat's folder or its repository. */
export async function readPage(cwd: string, input: string): Promise<FileText> {
  const asked = input.startsWith('~/')
    ? join(homedir(), input.slice(2))
    : isAbsolute(input)
      ? input
      : resolve(cwd, input);
  // The real path, links followed: a link inside the folder to a file outside it is refused.
  const real = await realpath(asked).catch(() => {
    throw new UserError(`No such file: ${input}`);
  });
  if (!PAGE.test(real)) throw new UserError('Only web pages (.html, .htm, .svg) can be previewed.');
  const repo = await findRepo(cwd).catch(() => undefined);
  const roots = await Promise.all(
    [cwd, ...(repo === undefined ? [] : [repo.root])].map((r) => realpath(r).catch(() => undefined)),
  );
  const inside = roots.some(
    (r) => r !== undefined && r !== sep && real.startsWith(r.endsWith(sep) ? r : `${r}${sep}`),
  );
  if (!inside) throw new UserError("That file is outside this chat's folder.");
  const st = await stat(real);
  if (!st.isFile()) throw new UserError(`Not a file: ${input}`);
  if (st.size > MAX_BYTES) throw new UserError('That page is too large to preview.');
  return { path: real, text: await readFile(real, 'utf8') };
}

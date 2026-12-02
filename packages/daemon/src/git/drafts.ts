/**
 * What the agent is asked when it drafts a commit message or a pull request:
 * the changes themselves and the repository's own style, so it needs no tools
 * (a side chat no one watches must not stop on a permission prompt).
 */
import { UserError } from '../util/errors.ts';
import { diffWorktree } from './diff.ts';
import type { Repo } from './repo.ts';
import { gitText } from './run.ts';

/** How much of the diff goes into the question. */
const MAX_PATCH_CHARS = 40_000;

const RULES =
  'Do not use any tools, do not change any files and do not run git yourself: everything you need is here. ' +
  'Reply with only the text asked for: no preamble, no code fence, nothing after it.';

async function recentSubjects(repo: Repo): Promise<string> {
  if (!repo.hasHead) return '(no commits yet)';
  return (await gitText(repo.root, ['log', '-n', '20', '--format=%s'])).trim();
}

/** The patches, cut to fit: each file's header line, then its hunks while there is room. */
async function patchText(repo: Repo): Promise<string> {
  const diff = await diffWorktree(repo);
  if (diff.files.length === 0) return '';
  const parts: string[] = [];
  let size = 0;
  for (const f of diff.files) {
    const head = `--- ${f.kind} ${f.from === undefined ? '' : `${f.from} -> `}${f.path} (+${f.added ?? 0} -${f.removed ?? 0})`;
    const body = f.patch !== undefined && size + f.patch.length < MAX_PATCH_CHARS ? f.patch : '';
    size += head.length + body.length;
    parts.push(body === '' ? head : `${head}\n${body}`);
  }
  return parts.join('\n');
}

export async function commitPrompt(repo: Repo): Promise<string> {
  const [patch, subjects] = await Promise.all([patchText(repo), recentSubjects(repo)]);
  if (patch === '') throw new UserError('There is nothing to commit.');
  return [
    'Write a git commit message for the changes below, which are not committed yet.',
    "Follow the style of this repository's recent commit subjects. A subject line of at most 72 characters; then, if it helps, a blank line and a short body saying what changed and why.",
    RULES,
    '',
    'Recent commit subjects:',
    subjects,
    '',
    'The changes:',
    patch,
  ].join('\n');
}

export async function prPrompt(repo: Repo, base: string | undefined): Promise<string> {
  const range = base === undefined ? ['-n', '30'] : [`${base}..HEAD`];
  const log = (await gitText(repo.root, ['log', ...range, '--format=%s%n%n%b%n---'])).trim();
  return [
    'Write a pull request for the commits below on this branch.',
    'The first line is the title (at most 72 characters), then a blank line, then the description in Markdown: what changed and why, and how it was tested if the commits say.',
    RULES,
    '',
    'The commits (newest first):',
    log === '' ? '(none)' : log,
  ].join('\n');
}

/** The branch a pull request would merge into: the remote's default branch. */
export async function defaultBase(repo: Repo): Promise<string | undefined> {
  const ref = await gitText(repo.root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], {
    okCodes: [1, 128],
  });
  return ref.trim() === '' ? undefined : ref.trim();
}

/** The agent's reply, without a code fence it may have put around it anyway. */
export function cleanDraft(text: string): string {
  const m = /^```[a-z]*\n([\s\S]*?)\n```$/.exec(text.trim());
  return (m?.[1] ?? text).trim();
}

/**
 * The Changes sheet: what changed in a chat's repository, one turn's changes
 * (TurnItem.changes) or everything not committed yet, file by file, each
 * opening to its diff. Loaded when first opened (changes.tsx).
 */
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type {
  GitChangeKind,
  GitDiff,
  GitDiffFile,
  GitDiffScope,
  GitStatus,
  TurnChanges,
} from '@wandr/protocol';
import { client } from '../../lib/client';
import { haptic } from '../../lib/util';
import { GlassButton } from '../../ui/glass';
import { Icon, Spinner } from '../../ui/icons';
import { openSheet } from '../../ui/overlay';
import { DiffView } from './tools';

const BADGE: Record<GitChangeKind, { letter: string; label: string }> = {
  added: { letter: 'A', label: 'Added' },
  untracked: { letter: 'A', label: 'New' },
  modified: { letter: 'M', label: 'Modified' },
  deleted: { letter: 'D', label: 'Deleted' },
  renamed: { letter: 'R', label: 'Renamed' },
  copied: { letter: 'C', label: 'Copied' },
  typechange: { letter: 'T', label: 'Type changed' },
  conflicted: { letter: '!', label: 'Conflict' },
};

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

function Counts({ added, removed }: { added: number; removed: number }): JSX.Element {
  return (
    <span class="git-counts">
      <span class="git-add">+{added}</span> <span class="git-del">−{removed}</span>
    </span>
  );
}

function FileRow({
  file,
  sessionId,
  scope,
}: {
  file: GitDiffFile;
  sessionId: string;
  scope: GitDiffScope;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [patch, setPatch] = useState(file.patch);
  const [loading, setLoading] = useState(false);
  const slash = file.path.lastIndexOf('/');
  const dir = slash < 0 ? '' : file.path.slice(0, slash + 1);
  const name = file.path.slice(slash + 1);
  const badge = BADGE[file.kind];
  const toggle = (): void => {
    haptic('light');
    const next = !open;
    setOpen(next);
    // Left out of the whole answer for room: this file alone fits.
    if (next && patch === undefined && file.omitted && !loading) {
      setLoading(true);
      void client
        .rpc({ t: 'git.diff', sessionId, scope, path: file.path })
        .then((d) => setPatch(d.files[0]?.patch))
        .catch(() => undefined)
        .finally(() => setLoading(false));
    }
  };
  return (
    <li class={`git-file ${open ? 'open' : ''}`} data-testid="git-file" data-path={file.path}>
      <button type="button" class="git-file-head" aria-expanded={open} onClick={toggle}>
        <span class={`git-badge k-${file.kind}`} title={badge.label} aria-label={badge.label}>
          {badge.letter}
        </span>
        <span class="git-path">
          {dir && <span class="git-dir">{dir}</span>}
          <span class="git-name">{name}</span>
          {file.from !== undefined && <span class="git-from">from {file.from}</span>}
        </span>
        {file.binary ? (
          <span class="git-counts">binary</span>
        ) : (
          <Counts added={file.added ?? 0} removed={file.removed ?? 0} />
        )}
        <Icon name={open ? 'up' : 'down'} size={13} stroke={2.5} class="git-chev" />
      </button>
      {open && (
        <div class="git-file-body">
          {patch !== undefined ? (
            <DiffView patch={patch} max={400} />
          ) : loading ? (
            <div class="git-note">
              <Spinner size={14} />
            </div>
          ) : (
            <div class="git-note">
              {file.binary
                ? 'A binary file: no lines to show.'
                : file.tooLarge
                  ? 'Too large to show here.'
                  : file.kind === 'deleted' || file.kind === 'renamed'
                    ? 'No changed lines.'
                    : 'No changes to show.'}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

type View = 'turn' | 'worktree';

function Changes({
  sessionId,
  turn,
  initial,
  close,
}: {
  sessionId: string;
  turn?: TurnChanges;
  initial: View;
  close: () => void;
}): JSX.Element {
  const [view, setView] = useState<View>(initial);
  const [diff, setDiff] = useState<GitDiff | null>(null);
  const [status, setStatus] = useState<GitStatus | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const checkpoint = view === 'turn' ? turn?.checkpoint : undefined;
  const scope: GitDiffScope = checkpoint === undefined ? { kind: 'worktree' } : { kind: 'turn', checkpoint };

  useEffect(() => {
    let live = true;
    setDiff(null);
    setError(null);
    client
      .rpc({
        t: 'git.diff',
        sessionId,
        scope: checkpoint === undefined ? { kind: 'worktree' } : { kind: 'turn', checkpoint },
      })
      .then((d) => live && setDiff(d))
      .catch(
        (err: unknown) => live && setError(err instanceof Error ? err.message : 'Could not read the changes'),
      );
    return () => {
      live = false;
    };
  }, [sessionId, checkpoint]);

  useEffect(() => {
    client
      .rpc({ t: 'git.status', sessionId })
      .then(setStatus)
      .catch(() => setStatus(null));
  }, [sessionId]);

  const files = diff?.files ?? [];
  return (
    <>
      <div class="sheet-head">
        <span class="glass-btn ghost" aria-hidden="true" />
        <h2>Changes</h2>
        <GlassButton icon="close" label="Close" iconSize={18} onClick={close} testid="changes-close" />
      </div>
      <div class="sheet-scroll git-sheet" data-testid="changes-view" data-view={view}>
        {status && (
          <div class="git-branch" data-testid="git-branch">
            <Icon name="branch" size={15} stroke={2} />
            <span class="git-branch-name">{status.branch ?? `detached at ${status.head ?? '?'}`}</span>
            {(status.ahead ?? 0) > 0 && <span class="git-ab">↑{status.ahead}</span>}
            {(status.behind ?? 0) > 0 && <span class="git-ab">↓{status.behind}</span>}
          </div>
        )}
        {turn && (
          <fieldset class="segmented git-seg" aria-label="Which changes">
            <button
              type="button"
              aria-pressed={view === 'turn'}
              data-testid="changes-turn"
              onClick={() => setView('turn')}
            >
              This turn
            </button>
            <button
              type="button"
              aria-pressed={view === 'worktree'}
              data-testid="changes-worktree"
              onClick={() => setView('worktree')}
            >
              Not committed
            </button>
          </fieldset>
        )}
        {error ? (
          <p class="git-empty error" role="alert">
            {error}
          </p>
        ) : diff === null ? (
          <div class="git-empty">
            <Spinner size={18} />
          </div>
        ) : files.length === 0 ? (
          <p class="git-empty" data-testid="changes-empty">
            {view === 'turn'
              ? 'This turn changed no files.'
              : 'Nothing to commit: the working tree is clean.'}
          </p>
        ) : (
          <>
            <div class="git-summary" data-testid="changes-summary">
              {plural(files.length, 'file')} · <Counts added={diff.added} removed={diff.removed} />
            </div>
            <ul class="git-files">
              {files.map((f) => (
                <FileRow key={`${view}:${f.path}`} file={f} sessionId={sessionId} scope={scope} />
              ))}
            </ul>
            {diff.truncated && <p class="git-note">Too many changes to show every line.</p>}
            {view === 'turn' && (
              <p class="git-note">
                What the folder looked like when the turn started and when it ended: edits made outside the
                chat during the turn are counted too.
              </p>
            )}
          </>
        )}
      </div>
    </>
  );
}

/** The Changes sheet: one turn's (with the uncommitted ones a tap away), or the uncommitted ones. */
export function openChangesSheet(sessionId: string, turn?: TurnChanges): void {
  openSheet(
    (close) => (
      <Changes sessionId={sessionId} turn={turn} initial={turn ? 'turn' : 'worktree'} close={close} />
    ),
    {
      testid: 'changes-sheet',
      label: 'Changes',
      large: true,
    },
  );
}

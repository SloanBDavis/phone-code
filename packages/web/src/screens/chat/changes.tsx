/**
 * What changed in a chat's repository: the chip under a turn that changed
 * files, and the Changes sheet it opens (changes-sheet.tsx, loaded when first
 * opened: the first screen stays small).
 */
import type { JSX } from 'preact';
import type { TurnChanges } from '@wandr/protocol';
import { haptic } from '../../lib/util';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/overlay';

export const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Lines added and removed. */
export function Counts({ added, removed }: { added: number; removed: number }): JSX.Element {
  return (
    <span class="git-counts">
      <span class="git-add">+{added}</span> <span class="git-del">−{removed}</span>
    </span>
  );
}

/** The Changes sheet: one turn's (with the uncommitted ones a tap away), or the uncommitted ones. */
export function openChanges(sessionId: string, turn?: TurnChanges): void {
  import('./changes-sheet').then(
    (m) => m.openChangesSheet(sessionId, turn),
    () => toast('Could not open the changes', 'warn'),
  );
}

/** Under a turn that changed files: how many and how much; opens them. */
export function TurnChangesChip({
  sessionId,
  changes,
}: {
  sessionId: string;
  changes: TurnChanges;
}): JSX.Element {
  return (
    <button
      type="button"
      class="turn-changes"
      data-testid="turn-changes"
      onClick={() => {
        haptic('light');
        openChanges(sessionId, changes);
      }}
    >
      <Icon name="diff" size={14} stroke={2.2} />
      <span>Changed {plural(changes.files, 'file')}</span>
      <Counts added={changes.added} removed={changes.removed} />
      <Icon name="forward" size={12} stroke={2.5} class="git-chev" />
    </button>
  );
}

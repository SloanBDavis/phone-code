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

/** Lines added and removed; a count of zero is left out ("+4", not "+4 −0"). */
export function Counts({ added, removed }: { added: number; removed: number }): JSX.Element | null {
  if (added === 0 && removed === 0) return null;
  return (
    <span class="git-counts">
      {added > 0 && <span class="git-add">+{added}</span>}
      {added > 0 && removed > 0 && ' '}
      {removed > 0 && <span class="git-del">−{removed}</span>}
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

/** In the footer of a turn that changed files: how many and how much; opens them. */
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
      aria-label={`Changed ${plural(changes.files, 'file')}: show them`}
      onClick={() => {
        haptic('light');
        openChanges(sessionId, changes);
      }}
    >
      <span>{plural(changes.files, 'file')}</span>
      <Counts added={changes.added} removed={changes.removed} />
      <Icon name="forward" size={11} stroke={2.6} class="git-chev" />
    </button>
  );
}

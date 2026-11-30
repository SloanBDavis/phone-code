import type { JSX } from 'preact';
import { awayNote } from '../lib/connection';
import { TopBar } from '../ui/chrome';
import { Spinner } from '../ui/icons';
import { usePaneButtons } from '../ui/drawer';

export function LoadingScreen(): JSX.Element {
  const { left, right } = usePaneButtons();
  const away = awayNote();
  return (
    <div class="screen" data-testid="screen-loading">
      <TopBar left={left} right={right} fade={false} />
      {away ? (
        <div class="center-fill">
          <div class="lazy-state" data-testid="away-note">
            <p>{away.text}</p>
            <button type="button" class="btn btn-secondary" onClick={away.run} data-testid="away-action">
              {away.action}
            </button>
          </div>
        </div>
      ) : (
        <div class="center-fill">
          <Spinner size={22} />
        </div>
      )}
    </div>
  );
}

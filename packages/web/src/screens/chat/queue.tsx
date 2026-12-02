import type { JSX } from 'preact';
import type { QueuedMessage, SessionInfo } from '@wandr/protocol';
import { picsOf } from '../../lib/images';
import { chatOf, queueHeld } from '../../lib/state';
import { Icon } from '../../ui/icons';
import { Thumbs } from '../../ui/thumbs';

/**
 * The messages that wait for the agent, oldest first, at the top of the composer.
 * They go out by themselves as soon as the agent can take one. After a turn that
 * was stopped or failed they stay, and the line above them says so and sends them.
 */
export function Queue({
  session,
  beside,
  onTakeBack,
  onSend,
}: {
  session: SessionInfo;
  /** There is a message to send in the box (sending it lets the queue go too). */
  beside: boolean;
  onTakeBack: (m: QueuedMessage) => void;
  onSend: () => void;
}): JSX.Element | null {
  // A message that just went out is in the transcript a moment before the session list says so.
  const sent = chatOf(session.id).ids.value;
  const queued = (session.queued ?? []).filter((m) => !sent.includes(m.id));
  if (queued.length === 0) return null;
  const held = queueHeld(session);
  return (
    <div class="queue" data-testid="queue" data-held={held}>
      <div class="queue-head">
        <span data-testid="queue-label">
          {held ? 'Paused' : 'Queued'}
          {queued.length > 1 && ` · ${queued.length}`}
        </span>
        {held && (
          <button
            type="button"
            class={`queue-send ${beside ? 'beside' : ''}`}
            data-testid="queue-send"
            onClick={onSend}
          >
            Send now
          </button>
        )}
      </div>
      <ul class="queue-list" aria-label="Queued messages">
        {queued.map((m) => (
          <li class="queue-item" key={m.id} data-testid="queue-item">
            <Thumbs pics={picsOf(session.id, m.images)} variant="queue" />
            {m.files && (
              <span class="queue-files">
                <Icon name="doc" size={14} stroke={2} />
                {m.files.length}
              </span>
            )}
            <span class="queue-text">
              {m.from === 'wandr' && <span class="queue-from">For the agent: </span>}
              {m.text}
            </span>
            <button
              type="button"
              class="queue-x"
              aria-label="Take back"
              title="Take back"
              data-testid="queue-take-back"
              onClick={() => onTakeBack(m)}
            >
              <Icon name="close" size={13} stroke={2.6} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * A pane of notes: offered in a new chat next to Terminal and Browser, kept like
 * a chat once opened, and drawn with the app's own components and design tokens.
 */
import type { PaneProps, WandrWeb } from '@wandr/mod-api';
import type { Note } from './daemon.ts';

/** The last part of a path: the folder's name. */
const folder = (path: string): string => path.split(/[\\/]/).findLast((p) => p !== '') ?? path;

const time = (at: number): string =>
  new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

const field = {
  flex: '1',
  minWidth: '0',
  height: '36px',
  padding: '0 14px',
  border: '0',
  borderRadius: '12px',
  background: 'var(--cell)',
  color: 'var(--label)',
  font: '400 16px/1.3 var(--font)',
  outline: 'none',
};

export function activate(wandr: WandrWeb): void {
  const { ui, useEffect, useState } = wandr;

  function NotesPane({ cwd }: PaneProps) {
    const [notes, setNotes] = useState<Note[] | undefined>(undefined);
    const [text, setText] = useState('');
    useEffect(() => {
      void wandr.call<Note[]>('list').then(setNotes);
    }, []);
    const add = async (): Promise<void> => {
      if (text.trim() === '') return;
      try {
        setNotes(await wandr.call<Note[]>('add', { text }));
        setText('');
      } catch (err) {
        ui.toast(err instanceof Error ? err.message : String(err), 'warn');
      }
    };
    return (
      <div style={{ paddingBottom: '24px' }}>
        <form
          style={{ display: 'flex', gap: '10px', alignItems: 'center', margin: '8px var(--gutter) 0' }}
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <input
            style={field}
            value={text}
            placeholder="A new note"
            aria-label="A new note"
            onInput={(e) => setText(e.currentTarget.value)}
          />
          <ui.Button variant="primary" size="small" disabled={text.trim() === ''} onClick={() => void add()}>
            Add
          </ui.Button>
        </form>
        {notes === undefined ? (
          <div style={{ display: 'grid', placeItems: 'center', padding: '48px' }}>
            <ui.Spinner size={22} />
          </div>
        ) : notes.length === 0 ? (
          <ui.Empty
            icon="doc"
            title="No notes yet"
            text="Write one above. Notes are kept on your computer."
          />
        ) : (
          <ui.Section
            title={notes.length === 1 ? '1 note' : `${notes.length} notes`}
            footnote={`Kept on your computer. Opened in ${folder(cwd)}.`}
          >
            {notes.toReversed().map((n) => (
              <ui.Row key={n.at} icon="doc" title={n.text} value={time(n.at)} />
            ))}
          </ui.Section>
        )}
      </div>
    );
  }

  wandr.pane({ id: 'notes', name: 'Notes', icon: 'doc', render: NotesPane });
}

import type { ModPaneRef, SessionInfo } from '@wandr/protocol';
import type { ProcessRoot } from '../agents/types.ts';
import { MOD_ID } from '../mods/manifest.ts';
import { UserError } from '../util/errors.ts';
import type { LiveSession, PersistedSession, SessionHost } from './types.ts';

/** A pane's id in its mod (`wandr.pane({ id })` in its web code). */
const PANE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The pane a session is to show, checked: a mod's id and a pane id. */
export function paneRef(raw: ModPaneRef | undefined): ModPaneRef {
  if (raw === undefined) throw new UserError('Which pane? A pane session needs a mod and a pane id.');
  if (!MOD_ID.test(raw.mod) || !PANE_ID.test(raw.id)) throw new UserError('That is not a pane of a mod.');
  return { mod: raw.mod, id: raw.id };
}

/**
 * A mod's pane (kind `pane`): something a mod's web code draws, kept as a session
 * so it is listed, tiled and opened again like a chat or a browser. Only which
 * pane of which mod lives here; the app draws it while the mod runs, and says the
 * mod is off when it does not. Like a browser, it runs nothing on the computer.
 */
export class PaneSession implements LiveSession {
  readonly info: SessionInfo;

  private constructor(
    private readonly host: SessionHost,
    info: SessionInfo,
    private titleLocked: boolean,
  ) {
    this.info = info;
  }

  static create(
    id: string,
    pane: ModPaneRef,
    cwd: string,
    title: string | undefined,
    host: SessionHost,
  ): PaneSession {
    const now = Date.now();
    const info: SessionInfo = {
      id,
      kind: 'pane',
      title: title ?? pane.id,
      cwd,
      createdAt: now,
      updatedAt: now,
      status: 'idle',
      pane,
    };
    return new PaneSession(host, info, false);
  }

  static restore(rec: PersistedSession, host: SessionHost): PaneSession {
    return new PaneSession(host, { ...rec.info, status: 'idle' }, rec.titleLocked);
  }

  // A pane has no stream: the app draws it from the mod's web code.
  subscribe(): Promise<void> {
    return Promise.resolve();
  }

  unsubscribe(): void {
    // Nothing to stop sending.
  }

  hasSubscribers(): boolean {
    return false;
  }

  pids(): ProcessRoot[] {
    return [];
  }

  rename(title: string): void {
    this.info.title = title;
    this.titleLocked = true;
    this.host.changed('structure');
  }

  setArchived(archived: boolean): Promise<void> {
    if (archived) this.info.archived = true;
    else delete this.info.archived;
    this.host.changed('structure');
    return Promise.resolve();
  }

  toRecord(): PersistedSession {
    return { info: this.info, seq: 0, titleLocked: this.titleLocked };
  }

  persist(): Promise<void> {
    return Promise.resolve();
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }

  removeFiles(): Promise<void> {
    return Promise.resolve();
  }
}

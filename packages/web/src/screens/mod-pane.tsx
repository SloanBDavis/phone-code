import type { SessionInfo } from '@wandr/protocol';
import { h, type JSX, type TargetedMouseEvent } from 'preact';
import { useContext, useState } from 'preact/hooks';
import { archiveSession, deleteSession, renameSession } from '../lib/actions';
import { client } from '../lib/client';
import { awayLabel } from '../lib/connection';
import { modName, onComputer, paneOf, webRuns } from '../lib/mods';
import { focused, panes } from '../lib/nav';
import { conn, host } from '../lib/state';
import { basename, haptic } from '../lib/util';
import { TopBar } from '../ui/chrome';
import { PaneContext, usePaneButtons } from '../ui/drawer';
import { GlassButton } from '../ui/glass';
import { Glyph } from '../ui/glyph';
import { Spinner } from '../ui/icons';
import { ModBoundary } from '../ui/mod-ui';
import { openMenu, toast } from '../ui/overlay';

/** Where a pane's mod is, when it cannot draw the pane. */
function Unavailable({ s }: { s: SessionInfo }): JSX.Element {
  const ref = s.pane;
  const mod = ref === undefined ? undefined : host.value?.mods?.find((m) => m.id === ref.mod);
  const run = ref === undefined ? undefined : webRuns.value.get(ref.mod);
  const [busy, setBusy] = useState(false);
  const name = mod?.name ?? ref?.mod ?? 'Its mod';
  // Starting: its web code is on its way.
  if (mod?.state === 'running' && (run === undefined || run.status === 'loading'))
    return (
      <div class="mod-pane-state" data-testid="mod-pane-state" data-state="loading">
        <Spinner size={22} />
      </div>
    );
  let state: string;
  let title: string;
  let text: string;
  if (mod === undefined) {
    state = 'gone';
    title = 'This pane’s mod is gone';
    text = `${name} is no longer on ${host.value?.name ?? 'your computer'}. Add it again to use this pane.`;
  } else if (run?.status === 'failed') {
    state = 'failed';
    title = `${name} did not start here`;
    text = run.error ?? 'Its web code failed.';
  } else if (mod.state === 'running') {
    state = 'missing';
    title = 'This pane is no longer in its mod';
    text = `${name} has no “${ref?.id ?? ''}” pane now.`;
  } else {
    state = 'off';
    title = 'This pane’s mod is off';
    text =
      mod.state === 'failed'
        ? `${name} could not start: ${mod.error ?? 'unknown error'}`
        : `Switch on ${name} in Settings, under Mods, to use this pane again.`;
  }
  const canSwitchOn = mod !== undefined && mod.state === 'off' && onComputer.value;
  return (
    <div class="mod-pane-state" data-testid="mod-pane-state" data-state={state}>
      <Glyph kind={`pane:${ref?.mod ?? ''}/${ref?.id ?? ''}`} size={56} />
      <h2>{title}</h2>
      <p>{text}</p>
      {canSwitchOn && (
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          disabled={busy}
          data-testid="mod-pane-enable"
          onClick={() => {
            haptic('light');
            setBusy(true);
            client
              .rpc({ t: 'mods.enable', mod: mod.id, enabled: true })
              .then((r) => {
                const h0 = host.peek();
                if (h0) host.value = { ...h0, mods: r.mods };
                return r;
              })
              // Only the computer itself may: from a phone the daemon says so.
              .catch((err: unknown) =>
                toast(err instanceof Error ? err.message : 'Could not switch it on', 'warn'),
              )
              .finally(() => setBusy(false));
          }}
        >
          {busy ? <Spinner size={15} /> : null}
          Switch On
        </button>
      )}
    </div>
  );
}

/**
 * A mod's pane (session kind `pane`): its title bar, like a terminal's, and
 * under it what the mod's web code draws, inside a boundary. Without the mod
 * (switched off, failed, removed) it says so, calmly, and keeps its place.
 */
export function ModPaneScreen({ s }: { s: SessionInfo }): JSX.Element {
  const pane = usePaneButtons();
  const k = useContext(PaneContext);
  const p = paneOf(s.pane);
  const run = s.pane === undefined ? undefined : webRuns.value.get(s.pane.mod);
  const isFocused = panes.value[focused.value]?.k === k;
  const link = conn.value.status;
  const menu = (e: TargetedMouseEvent<HTMLButtonElement>): void =>
    openMenu(
      e.currentTarget,
      [
        {
          items: [
            { label: 'Rename', icon: 'pencil', onSelect: () => void renameSession(s), testid: 'menu-rename' },
            {
              label: 'Archive',
              icon: 'archive',
              onSelect: () => void archiveSession(s),
              testid: 'menu-archive',
            },
          ],
        },
        {
          items: [
            {
              label: 'Close Pane',
              icon: 'trash',
              destructive: true,
              onSelect: () => void deleteSession(s),
              testid: 'menu-delete',
            },
          ],
        },
      ],
      { testid: 'pane-menu' },
    );
  return (
    <div
      class="screen grouped mod-pane-screen"
      data-testid="screen-pane"
      data-session-id={s.id}
      data-mod={s.pane?.mod}
      data-pane={s.pane?.id}
    >
      <div class="scroll mod-pane-scroll">
        {p !== undefined && run !== undefined ? (
          <ModBoundary key={p.gen} mod={p.mod} gen={p.gen} what={`pane ${p.id}`} broken>
            <div class="mod-pane-body" data-mod={p.mod}>
              {h(p.render, { sessionId: s.id, title: s.title, cwd: s.cwd, focused: isFocused })}
            </div>
          </ModBoundary>
        ) : (
          <Unavailable s={s} />
        )}
      </div>
      <TopBar
        fade
        left={pane.left}
        titleSlot={
          <GlassButton class="title-capsule" onClick={menu} testid="pane-title">
            <span class="title-main">{s.title}</span>
            <span class="title-sub">
              {link !== 'open' && <span class="dot warn pulse" />}
              {link !== 'open'
                ? awayLabel(link)
                : `${s.pane === undefined ? 'Pane' : modName(s.pane.mod)} · ${basename(s.cwd)}`}
            </span>
          </GlassButton>
        }
        right={pane.right}
      />
    </div>
  );
}

import type { ModInfo, ModsList } from '@wandr/protocol';
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { client } from '../lib/client';
import { host } from '../lib/state';
import { haptic } from '../lib/util';
import { SOURCE_URL } from '../lib/version';
import { Icon, Spinner } from '../ui/icons';
import { toast } from '../ui/overlay';

const DOCS_URL = `${SOURCE_URL}/blob/main/docs/mods.md`;

/** What a mod adds, as short labels: its agents, commands, tools, hooks and theme. */
function addsOf(m: ModInfo): string[] {
  const a = m.adds;
  return [
    ...a.harnesses.map((h) => h.name),
    ...a.commands.map((c) => `/${c}`),
    ...(a.tools.length > 0 ? [a.tools.length === 1 ? `Tool: ${a.tools[0]}` : `${a.tools.length} tools`] : []),
    ...(a.hooks.includes('permissions') ? ['Approvals'] : []),
    ...(a.hooks.some((h) => h !== 'permissions') ? ['Hooks'] : []),
    ...(a.theme ? ['Theme'] : []),
  ];
}

function stateLabel(m: ModInfo): string {
  if (m.state === 'failed') return 'Failed';
  return m.state === 'running' ? 'On' : 'Off';
}

function ModRow({
  mod,
  canManage,
  busy,
  toggle,
}: {
  mod: ModInfo;
  canManage: boolean;
  busy: boolean;
  toggle: (on: boolean) => void;
}): JSX.Element {
  const adds = addsOf(mod);
  const failed = mod.state === 'failed';
  return (
    <div
      class={`cell static mod-row${mod.enabled ? '' : ' off'}`}
      data-testid="mod-row"
      data-mod={mod.id}
      data-state={mod.state}
    >
      <span class={`cell-icon mod-icon${failed ? ' failed' : ''}`}>
        <Icon name={failed ? 'warn' : 'puzzle'} size={17} stroke={2} />
      </span>
      <span class="cell-main">
        <span class="cell-title">
          {mod.name}
          {mod.version !== '' && <span class="mod-version"> {mod.version}</span>}
        </span>
        {mod.description !== undefined && <span class="cell-sub mod-text">{mod.description}</span>}
        {adds.length > 0 && (
          <span class="mod-adds" data-testid="mod-adds">
            {adds.map((label) => (
              <span class="mod-chip" key={label}>
                {label}
              </span>
            ))}
          </span>
        )}
        {failed && mod.error !== undefined && (
          <span class="cell-sub mod-text mod-error" data-testid="mod-error">
            {mod.error}
          </span>
        )}
        {mod.errors !== undefined && (
          <span class="cell-sub mod-text mod-warn" data-testid="mod-errors">
            {mod.errors === 1 ? '1 error' : `${mod.errors} errors`}
            {mod.lastError !== undefined ? `: ${mod.lastError}` : ''}
          </span>
        )}
        {mod.restart === true && (
          <span class="cell-sub mod-text mod-warn">Its code changed: restart wandr to run it.</span>
        )}
      </span>
      {busy && <Spinner size={16} />}
      {canManage ? (
        <input
          type="checkbox"
          class="switch"
          checked={mod.enabled}
          disabled={busy}
          aria-label={`${mod.name} on`}
          data-testid="mod-toggle"
          onChange={(e) => toggle(e.currentTarget.checked)}
        />
      ) : (
        <span class={`cell-value${failed ? ' warn' : ''}`} data-testid="mod-state">
          {stateLabel(mod)}
        </span>
      )}
    </div>
  );
}

/**
 * Settings → Mods: what each mod installed on this computer adds, and whether it
 * runs. Anyone signed in sees them; only the computer itself switches them on or
 * off (a mod runs with all your access there), and installing is `wandr mod`.
 */
export function ModsSection(): JSX.Element | null {
  const [list, setList] = useState<ModsList | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const live = host.value?.mods;
  useEffect(() => {
    client.rpc({ t: 'mods.list' }).then(
      (r) => {
        setList(r);
        return r;
      },
      () => undefined,
    );
  }, []);
  // A wandr without mods says nothing about them.
  if (live === undefined && list === null) return null;
  const mods = live ?? list?.mods ?? [];
  const canManage = list?.canManage === true;
  const toggle = (m: ModInfo, on: boolean): void => {
    haptic('light');
    setBusy(m.id);
    client
      .rpc({ t: 'mods.enable', mod: m.id, enabled: on })
      .then((r) => {
        setList(r);
        const h = host.peek();
        if (h) host.value = { ...h, mods: r.mods };
        const now = r.mods.find((x) => x.id === m.id);
        if (now?.state === 'failed') toast(`${m.name} could not start`, 'warn');
        return r;
      })
      .catch((err: unknown) => toast(err instanceof Error ? err.message : 'Could not change it', 'warn'))
      .finally(() => setBusy(null));
  };
  return (
    <section class="section" data-testid="settings-mods">
      <h2 class="section-head">Mods</h2>
      <div class="list">
        {mods.length === 0 ? (
          <div class="cell static" data-testid="mods-empty">
            <span class="cell-icon">
              <Icon name="puzzle" size={17} stroke={2} />
            </span>
            <span class="cell-main cell-title">No mods</span>
          </div>
        ) : (
          mods.map((m) => (
            <ModRow
              key={m.id}
              mod={m}
              canManage={canManage}
              busy={busy === m.id}
              toggle={(on) => toggle(m, on)}
            />
          ))
        )}
      </div>
      <p class="footnote" data-testid="mods-note">
        {mods.length === 0 ? (
          <>
            Mods add agents, slash commands, tools and themes. To add one, run{' '}
            <code class="cmd">wandr mod add &lt;folder or git URL&gt;</code> on your computer.{' '}
          </>
        ) : canManage ? (
          <>
            Mods run on this computer with your access. Add and remove them with{' '}
            <code class="cmd">wandr mod</code> in a terminal.{' '}
          </>
        ) : (
          <>
            Mods are switched on and off on the computer itself, not from here: a mod runs there with all your
            access.{' '}
          </>
        )}
        <a href={DOCS_URL} target="_blank" rel="noopener noreferrer" data-testid="mods-docs">
          How mods work
        </a>
      </p>
    </section>
  );
}

import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { DEFAULT_AGENT, type PermissionMode, type SessionInfo } from '@wandr/protocol';
import {
  CLASSIC_MODES,
  currentModel,
  modelLabel,
  modelOptions,
  sessionEfforts,
  sessionModels,
} from '../../lib/agents';
import { client } from '../../lib/client';
import {
  agentInfo,
  draft,
  draftHost,
  draftMachine,
  draftWorktree,
  harnessList,
  openTerminal,
  pickFolder,
  pickMachine,
  pickEffort,
  pickHarness,
  pickMode,
  pickModel,
  refreshHost,
  type Harness,
} from '../../lib/harness';
import { openNew } from '../../lib/nav';
import { host } from '../../lib/state';
import { setHarnessPrefs } from '../../lib/storage';
import { basename, copyText, haptic } from '../../lib/util';
import { Glyph, agentGlyph } from '../../ui/glyph';
import { Icon, type IconName } from '../../ui/icons';
import { lazy } from '../../ui/lazy';
import { alertDialog, openMenu, openSheet, toast } from '../../ui/overlay';

export const MODES: Array<{
  mode: PermissionMode;
  label: string;
  short: string;
  icon: IconName;
  hint: string;
}> = [
  {
    mode: 'default',
    label: 'Ask before acting',
    short: 'Ask',
    icon: 'shield',
    hint: 'Approve edits and commands',
  },
  {
    mode: 'acceptEdits',
    label: 'Accept edits',
    short: 'Edits',
    icon: 'pencil',
    hint: 'Edits apply, commands still ask',
  },
  { mode: 'plan', label: 'Plan only', short: 'Plan', icon: 'list', hint: 'Read and plan, change nothing' },
  {
    mode: 'auto',
    label: 'Auto',
    short: 'Auto',
    icon: 'shieldAuto',
    hint: 'Safe actions go ahead, risky ones ask',
  },
  {
    mode: 'bypassPermissions',
    label: 'Bypass permissions',
    short: 'Bypass',
    icon: 'bolt',
    hint: 'Never ask. Use with care',
  },
];

const DEFAULT_MODE = {
  mode: 'default',
  label: 'Ask before acting',
  short: 'Ask',
  icon: 'shield',
  hint: 'Approve edits and commands',
} as const;

export function modeInfo(m: PermissionMode | undefined): (typeof MODES)[number] {
  return MODES.find((x) => x.mode === m) ?? DEFAULT_MODE;
}

const SHORT: Record<string, string> = { claude: 'Claude', codex: 'Codex', terminal: 'Terminal' };

function harnessName(id: Harness): string {
  return id === 'terminal' ? 'Terminal' : (agentInfo(id)?.name ?? id);
}

function shortName(id: Harness): string {
  return SHORT[id] ?? harnessName(id);
}

/** The command in a setup hint, the part worth copying: `codex login`, or what follows "run:". */
function commandIn(hint: string): string | null {
  const tick = /`([^`]+)`/.exec(hint);
  if (tick?.[1]) return tick[1];
  return /\brun:?\s+(.+?)\.?$/i.exec(hint)?.[1]?.trim() ?? null;
}

async function explainSetup(id: Harness): Promise<void> {
  const hint = agentInfo(id)?.setupHint ?? 'It is not installed on this computer.';
  const cmd = commandIn(hint);
  const ok = await alertDialog({
    title: `Set up ${harnessName(id)}`,
    message: `${hint} Once it is set up, it shows up here as ready.`,
    confirm: cmd ? 'Copy command' : 'OK',
    cancel: 'Close',
    testid: 'setup-dialog',
  });
  if (ok && cmd && (await copyText(cmd))) toast('Copied', 'check');
}

/**
 * The harness picker is also the answer to "what can I use on this
 * computer": ready ones first, the rest dimmed with what to do about them.
 */
export function HarnessChip({
  session,
  onSwitch,
}: {
  session?: SessionInfo;
  /** A different harness in a chat with messages starts a new chat. */
  onSwitch?: () => void;
}): JSX.Element {
  const current: Harness = session
    ? session.kind === 'terminal'
      ? 'terminal'
      : (session.agent ?? DEFAULT_AGENT)
    : draft.value.harness;
  const cwd = session?.cwd ?? draft.value.cwd;
  // An agent the host does not offer for new chats (Cursor's app): the session names it.
  const named = current !== 'terminal' && !agentInfo(current) ? session?.agentName : undefined;
  const label = named ?? shortName(current);
  const list = harnessList();
  const choose = (id: Harness): void => {
    if (id === current) return;
    if (id === 'terminal') {
      void openTerminal(cwd);
      return;
    }
    pickHarness(id);
    if (session) {
      onSwitch?.();
      openNew();
    }
  };
  const item = (h: (typeof list)[number]): Parameters<typeof openMenu>[1][number]['items'][number] => ({
    label: harnessName(h.id),
    lead: <Glyph kind={h.id === 'terminal' ? 'terminal' : agentGlyph(h.id)} size={28} />,
    hint: h.info?.setupHint
      ? h.info.setupHint
      : h.available
        ? h.id === 'terminal'
          ? `Opens a shell in ${basename(cwd) || cwd}`
          : h.info?.version
            ? `v${h.info.version}`
            : 'Ready'
        : 'Not installed on this computer',
    checked: h.id === current,
    dim: !h.available,
    testid: `harness-${h.id}`,
    onSelect: () => (h.available ? choose(h.id) : void explainSetup(h.id)),
  });
  return (
    <button
      type="button"
      class="chip harness-chip"
      data-testid="composer-harness"
      data-harness={current}
      aria-label={`Harness: ${named ?? harnessName(current)}`}
      onClick={(e) => {
        void refreshHost();
        openMenu(
          e.currentTarget,
          [
            {
              title: `On ${host.value?.name ?? 'this computer'}`,
              items: list.filter((h) => h.available).map(item),
            },
            { title: 'Not set up', items: list.filter((h) => !h.available).map(item) },
          ],
          { testid: 'harness-menu' },
        );
      }}
    >
      {current === 'terminal' && <Icon name="terminal" size={13} stroke={2.2} />}
      <span class="chip-text">{label}</span>
    </button>
  );
}

export function ModelChip({ session }: { session?: SessionInfo }): JSX.Element | null {
  const d = draft.value;
  const models = session ? sessionModels(session, host.value) : modelOptions(d.info);
  if (!models.length) return null;
  const model = session ? session.model : d.model;
  const current = currentModel(model, models);
  const harness = session ? (session.agent ?? DEFAULT_AGENT) : d.harness;
  const set = (id: string): void => {
    const opt = models.find((m) => m.id === id);
    setHarnessPrefs(harness, { model: opt?.isDefault ? undefined : id });
    if (session) client.send({ t: 'chat.setModel', sessionId: session.id, model: id });
  };
  return (
    <button
      type="button"
      class="chip"
      data-testid="composer-model"
      onClick={(e) =>
        openMenu(
          e.currentTarget,
          [
            {
              title: 'Model',
              items: [
                // Before a session, "Default" sends no model: the agent's own default.
                ...(!session && !models.some((m) => m.isDefault)
                  ? [
                      {
                        label: 'Default',
                        checked: !model,
                        testid: 'model-default',
                        onSelect: () => pickModel(undefined),
                      },
                    ]
                  : []),
                ...models.map((m) => ({
                  label: m.name ?? m.id,
                  ...(m.description ? { hint: m.description } : {}),
                  checked: session ? m.id === current?.id : m.isDefault ? !model : m.id === model,
                  testid: `model-${m.id}`,
                  onSelect: () => set(m.id),
                })),
              ],
            },
          ],
          { testid: 'model-menu' },
        )
      }
    >
      <span class="chip-text">{modelLabel(model, models) ?? 'Default'}</span>
    </button>
  );
}

/**
 * The thinking level. Its levels come from the model (or an ACP session), so
 * the chip goes away with a model that has none.
 */
export function EffortChip({ session }: { session?: SessionInfo }): JSX.Element | null {
  const d = draft.value;
  const efforts = session ? sessionEfforts(session, host.value) : d.efforts;
  if (!efforts.length || session?.kind === 'terminal') return null;
  const harness = session ? (session.agent ?? DEFAULT_AGENT) : d.harness;
  // In a session, what the agent reports; before one, the choice to send.
  const chosen = session ? session.effort : d.effort;
  const fallback = session
    ? currentModel(session.model, sessionModels(session, host.value))?.defaultEffort
    : d.defaultEffort;
  const value = chosen ?? fallback;
  const cur = efforts.find((e) => e.id === value);
  const label = cur ? (cur.name ?? cur.id) : (value ?? 'Default');
  const set = (id: string): void => {
    setHarnessPrefs(harness, { effort: id });
    if (session) client.send({ t: 'chat.setEffort', sessionId: session.id, effort: id });
  };
  return (
    <button
      type="button"
      class="chip"
      data-testid="composer-effort"
      aria-label={`Thinking level: ${label}`}
      onClick={(e) =>
        openMenu(
          e.currentTarget,
          [
            {
              title: 'Thinking level',
              items: [
                // Before a session, "Default" sends no level: the agent's own setting.
                ...(!session && !fallback
                  ? [
                      {
                        label: 'Default',
                        checked: !chosen,
                        testid: 'effort-default',
                        onSelect: () => pickEffort(undefined),
                      },
                    ]
                  : []),
                ...efforts.map((x) => ({
                  label: x.name ?? x.id,
                  hint: x.description,
                  checked: x.id === value,
                  testid: `effort-${x.id}`,
                  onSelect: () => set(x.id),
                })),
              ],
            },
          ],
          { testid: 'effort-menu' },
        )
      }
    >
      <span class="chip-text">{label}</span>
    </button>
  );
}

export function ModeChip({ session }: { session?: SessionInfo }): JSX.Element | null {
  const d = draft.value;
  const offered = session ? (session.permissionModes ?? CLASSIC_MODES) : d.modes;
  if (!offered.length || session?.kind === 'terminal') return null;
  const value = session ? (session.permissionMode ?? 'default') : d.mode;
  const harness = session ? (session.agent ?? DEFAULT_AGENT) : d.harness;
  const m = modeInfo(value);
  return (
    <button
      type="button"
      class={`chip mode-${value}`}
      data-testid="composer-mode"
      onClick={(e) =>
        openMenu(
          e.currentTarget,
          [
            {
              title: 'Permissions',
              items: MODES.filter((x) => offered.includes(x.mode)).map((x) => ({
                label: x.label,
                hint: x.hint,
                icon: x.icon,
                checked: x.mode === value,
                destructive: x.mode === 'bypassPermissions',
                testid: `mode-${x.mode}`,
                onSelect: () => {
                  if (session) {
                    setHarnessPrefs(harness, { mode: x.mode });
                    client.send({ t: 'chat.setMode', sessionId: session.id, permissionMode: x.mode });
                  } else pickMode(x.mode);
                },
              })),
            },
          ],
          { testid: 'mode-menu' },
        )
      }
    >
      <Icon name={m.icon} size={13} stroke={2.2} />
      <span class="chip-text">{m.short}</span>
    </button>
  );
}

const FolderSheet = lazy(() => import('../folder'));

export function openFolderPicker(start: string, onPick: (p: string) => void, machine?: string): void {
  void FolderSheet.preload();
  openSheet((close) => <FolderSheet start={start} onPick={onPick} close={close} machine={machine} />, {
    testid: 'folder-sheet',
    label: 'Choose folder',
    large: true,
  });
}

/**
 * A new chat in a git repository can have a worktree of its own: its own
 * branch and checkout. Shown only when the folder is in a repository.
 */
export function WorktreeChip(): JSX.Element | null {
  const cwd = draft.value.cwd;
  const machine = draftMachine.value;
  const [repo, setRepo] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    setRepo(null);
    const look = async (): Promise<void> => {
      const inRepo = await client
        .rpc({ t: 'fs.list', path: cwd, ...(machine === null ? {} : { machine }) })
        .then(
          (r) => r.repo === true,
          () => false,
        );
      if (!live) return;
      setRepo(inRepo);
      if (!inRepo) draftWorktree.value = false;
    };
    void look();
    return () => {
      live = false;
    };
  }, [cwd, machine]);
  if (repo !== true) return null;
  const on = draftWorktree.value;
  return (
    <button
      type="button"
      class={`chip worktree-chip ${on ? 'on' : ''}`}
      aria-pressed={on}
      data-testid="composer-worktree"
      title={on ? 'This chat gets its own branch and checkout' : 'Work in this checkout'}
      onClick={() => {
        haptic('light');
        draftWorktree.value = !on;
      }}
    >
      <Icon name="branch" size={13} stroke={2.2} />
      <span class="chip-text">{on ? 'New worktree' : 'Worktree'}</span>
    </button>
  );
}

/** Which computer a new chat starts on, when others are linked (HostInfo.machines). */
export function MachineChip(): JSX.Element | null {
  const machines = host.value?.machines ?? [];
  if (machines.length === 0) return null;
  const current = draftMachine.value;
  const name =
    current === null ? (host.value?.name ?? 'This computer') : machines.find((m) => m.id === current)?.name;
  return (
    <button
      type="button"
      class={`chip machine-chip ${current === null ? '' : 'on'}`}
      data-testid="composer-machine"
      data-machine={current ?? ''}
      onClick={(e) =>
        openMenu(
          e.currentTarget,
          [
            {
              title: 'Start on',
              items: [
                {
                  label: host.value?.name ?? 'This computer',
                  hint: 'this computer',
                  icon: 'laptop',
                  checked: current === null,
                  onSelect: () => pickMachine(null),
                  testid: 'machine-here',
                },
                ...machines.map((m) => ({
                  label: m.name,
                  hint: m.online ? 'linked' : 'offline',
                  icon: 'device' as const,
                  checked: current === m.id,
                  disabled: !m.online,
                  onSelect: () => pickMachine(m.id),
                  testid: `machine-${m.id}`,
                })),
              ],
            },
          ],
          { testid: 'machine-menu' },
        )
      }
    >
      <Icon name="laptop" size={13} stroke={2.2} />
      <span class="chip-text">{name ?? 'Computer'}</span>
    </button>
  );
}

/** Where a new chat runs: the last folder used with this harness, else home. */
export function FolderChip(): JSX.Element {
  const d = draft.value;
  return (
    <button
      type="button"
      class="chip folder-chip"
      data-testid="composer-folder"
      title={d.cwd}
      onClick={() => openFolderPicker(d.cwd, (p) => pickFolder(p), draftMachine.value ?? undefined)}
    >
      <Icon name="folder" size={13} stroke={2.2} />
      <span class="chip-text">{d.cwd === draftHost.value?.home ? '~' : basename(d.cwd) || d.cwd}</span>
    </button>
  );
}

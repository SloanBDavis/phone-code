import type { JSX, TargetedMouseEvent } from 'preact';
import { useSignal } from '@preact/signals';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SessionInfo } from '@wandr/protocol';
import '../../styles/chat.css';
import {
  archiveSession,
  copyLastResponse,
  deleteSession,
  renameSession,
  setCursorConnected,
} from '../../lib/actions';
import { CURSOR_APP, agentShortLabel, isCursorChat } from '../../lib/agents';
import { client } from '../../lib/client';
import { awayLabel, connectionOf } from '../../lib/connection';
import {
  draft,
  draftHost,
  draftMachine,
  draftRepo,
  draftWorktree,
  harnessList,
  openBrowser,
  openPane,
  openTerminal,
  pickHarness,
  quickHarnesses,
  refreshHost,
  retryStart,
  starting,
} from '../../lib/harness';
import { moveInList } from '../../lib/keys';
import { chatInfo, paneKinds } from '../../lib/mods';
import { openChat } from '../../lib/nav';
import { canSideChat, composerInsert, sendToMain, startSideChat } from '../../lib/side';
import { chatOf, conn, host, isDemo, sessionById } from '../../lib/state';
import { loadDraft, markSeen, saveDraft, seen } from '../../lib/storage';
import { basename, copyText, haptic, soon, tildify } from '../../lib/util';
import { TopBar } from '../../ui/chrome';
import { usePaneButtons } from '../../ui/drawer';
import { GlassButton, GlassSurface } from '../../ui/glass';
import { openChanges } from './changes';
import { Glyph, agentGlyph } from '../../ui/glyph';
import { Icon, Spinner } from '../../ui/icons';
import { ModSlot, slotCount } from '../../ui/mod-ui';
import { openMenu, toast } from '../../ui/overlay';
import { askPreviewPort, useServers } from '../preview/strip';
import { openComputer } from '../sidebar';
import { AskBar } from './asks';
import { Composer } from './composer';
import { RunningStrip } from './tools';
import { PendingBubble } from './items';
import { Transcript, type ScrollApi } from './transcript';

const STATUS_LABEL = {
  idle: 'Ready',
  running: 'Working…',
  waiting: 'Needs you',
  exited: 'Ended',
  error: 'Error',
} as const;

/** Cursor's app: it waits for a reply, or its next message has to come from the computer. */
const CURSOR_STATUS_LABEL = {
  ...STATUS_LABEL,
  idle: 'Continue in Cursor',
  waiting: 'Waiting for your reply',
} as const;

/** Plain http, said once, in the first new chat: what is limited and how to fix it. */
function HttpNote(): JSX.Element | null {
  const [hidden, setHidden] = useState(() => seen('http'));
  if (hidden || isDemo.value || connectionOf(host.value).secure) return null;
  return (
    <div class="http-note" data-testid="http-note">
      <Icon name="info" size={17} />
      <span>
        This connection is plain http: no notifications or opening without a connection.{' '}
        <button type="button" class="link-btn" onClick={openComputer}>
          How to fix
        </button>
      </span>
      <button
        type="button"
        class="link-btn"
        data-testid="http-note-dismiss"
        onClick={() => {
          markSeen('http');
          setHidden(true);
        }}
      >
        OK
      </button>
    </div>
  );
}

/**
 * Cursor is on this computer but not followed: one line offering it, until
 * connected or dismissed (the switch also lives in This computer).
 */
function CursorSuggestion(): JSX.Element | null {
  const [hidden, setHidden] = useState(() => seen('cursor'));
  const [busy, setBusy] = useState(false);
  const c = host.value?.cursor;
  if (hidden || !c?.installed || c.connected) return null;
  const connect = (): void => {
    haptic('light');
    setBusy(true);
    setCursorConnected(true)
      .then(() => toast('Following your Cursor chats', 'check'))
      .catch((e: unknown) => toast(e instanceof Error ? e.message : 'Could not connect Cursor', 'warn'))
      .finally(() => setBusy(false));
  };
  return (
    <div class="cursor-suggestion" data-testid="cursor-suggestion">
      <Glyph kind={CURSOR_APP} size={28} />
      <span class="cursor-suggestion-text">
        <span class="cursor-suggestion-title">Follow your Cursor chats here</span>
        <span class="cursor-suggestion-sub">See them live and reply when a turn ends.</span>
      </span>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        disabled={busy}
        onClick={connect}
        data-testid="cursor-connect"
      >
        {busy ? <Spinner size={15} /> : 'Connect'}
      </button>
      <button
        type="button"
        class="cursor-suggestion-x"
        aria-label="Not now"
        data-testid="cursor-dismiss"
        onClick={() => {
          markSeen('cursor');
          setHidden(true);
        }}
      >
        <Icon name="close" size={14} stroke={2.6} />
      </button>
    </div>
  );
}

/** One choice on the new chat screen: a glyph, a name, and a check on the one this chat is set to. */
function QuickPick({
  pick,
  glyph,
  label,
  hint,
  current = false,
  onPick,
}: {
  pick: string;
  glyph: string;
  label: string;
  hint?: string;
  current?: boolean;
  onPick: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      class={`quick-pick ${current ? 'current' : ''}`}
      data-testid="quick-pick"
      data-pick={pick}
      data-current={current}
      aria-pressed={current}
      onClick={onPick}
      onKeyDown={(e) => moveInList(e, e.currentTarget.closest('.quick-picks') ?? document, '.quick-pick')}
    >
      <Glyph kind={glyph} size={30} />
      <span class="quick-pick-label">{label}</span>
      {hint !== undefined && <span class="quick-pick-hint">{hint}</span>}
      {current && <Icon name="check" size={17} stroke={2.6} class="quick-pick-check" />}
    </button>
  );
}

/** A terminal in the new chat's folder and computer, a browser, or a mod's pane (on this computer). */
function ToolPicks(): JSX.Element {
  const linked = draftMachine.value !== null;
  const here = linked ? { hint: `on ${host.value?.name ?? 'this computer'}` } : {};
  return (
    <div class="quick-group">
      <QuickPick pick="terminal" glyph="terminal" label="Terminal" onPick={() => void openTerminal()} />
      <QuickPick
        pick="browser"
        glyph="browser"
        label="Browser"
        // The new chat is set to a linked computer: the browser is this one's.
        {...(linked ? { hint: `on ${host.value?.name ?? 'this computer'}` } : {})}
        onPick={() => void openBrowser()}
      />
      {paneKinds().map((p) => (
        <QuickPick
          key={`${p.mod}/${p.id}`}
          pick={`pane:${p.mod}/${p.id}`}
          glyph={`pane:${p.mod}/${p.id}`}
          label={p.name}
          {...here}
          onPick={() => void openPane(p)}
        />
      ))}
    </div>
  );
}

/**
 * What a new chat can start as, a tap each: the agents used most recently
 * (picking one sets this chat to it, as the harness chip does), a terminal and
 * a browser.
 */
function QuickPicks({ onAgent }: { onAgent: () => void }): JSX.Element {
  const current = draft.value.harness;
  const agents = quickHarnesses.value;
  return (
    <div class="quick-picks" data-testid="quick-picks">
      {agents.length > 0 && (
        <div class="quick-group">
          {agents.map((a) => (
            <QuickPick
              key={a.id}
              pick={a.id}
              glyph={agentGlyph(a.id)}
              label={a.name}
              current={a.id === current}
              onPick={() => {
                haptic('light');
                pickHarness(a.id);
                onAgent();
              }}
            />
          ))}
        </div>
      )}
      <ToolPicks />
    </div>
  );
}

/** A new chat before its first message: what it will run, what else it could be, or how to set up an agent. */
function NewChatEmpty({ onAgent }: { onAgent: () => void }): JSX.Element {
  const d = draft.value;
  // The computer it will run on: this one or a linked one.
  const h = draftHost.value;
  const ready = harnessList().filter((x) => x.available && x.id !== 'terminal');
  const name = h?.name ?? 'your computer';
  if (h && ready.length === 0)
    return (
      <div class="chat-empty" data-testid="new-chat-empty" data-state="no-agent">
        <CursorSuggestion />
        <Glyph kind="app" size={58} />
        <h2>No coding agent on {name} yet</h2>
        <p>
          Install one on your computer and it shows up here. Meanwhile, the terminal and the browser work.
        </p>
        <ul class="setup-hints" data-testid="setup-hints">
          {harnessList()
            .filter((x) => !x.available)
            .map((x) => (
              <li key={x.id}>
                <strong>{x.info?.name ?? x.id}</strong>
                <span>{x.info?.setupHint ?? 'Not installed'}</span>
              </li>
            ))}
        </ul>
        <div class="quick-picks" data-testid="quick-picks">
          <ToolPicks />
        </div>
        <HttpNote />
      </div>
    );
  return (
    <div class="chat-empty" data-testid="new-chat-empty" data-state={d.info?.available ? 'ready' : 'setup'}>
      <CursorSuggestion />
      <Glyph kind="app" size={58} />
      <h2>{d.info?.name ?? 'New chat'}</h2>
      <p>
        in <code class="cmd">{tildify(d.cwd, h?.home)}</code> on {name}
        {draftWorktree.value && draftRepo.value === true && ', in a new worktree'}
      </p>
      {d.info && (!d.info.available || d.info.setupHint) && (
        <p class="harness-hint" data-testid="harness-hint">
          <Icon name="warn" size={16} />
          {d.info.setupHint ?? 'Not installed on this computer.'}
        </p>
      )}
      <QuickPicks onAgent={onAgent} />
      <HttpNote />
    </div>
  );
}

/** In a side chat, above its message box: whose side chat it is, and what to do with it. */
function SideChatBar({ s, parentId }: { s: SessionInfo; parentId: string }): JSX.Element {
  const parent = sessionById(parentId);
  return (
    <GlassSurface class="side-bar" data-testid="side-bar">
      <button
        type="button"
        class="side-bar-parent"
        data-testid="side-parent"
        disabled={!parent}
        onClick={() => openChat(parentId)}
      >
        <Icon name="split" size={15} />
        <span class="side-bar-text">
          Side chat of <strong>{parent?.title ?? 'a chat that is gone'}</strong>
        </span>
      </button>
      <button
        type="button"
        class="side-bar-btn"
        data-testid="side-send"
        disabled={!parent}
        onClick={() => sendToMain(s)}
      >
        Send to main
      </button>
      <button
        type="button"
        class="side-bar-btn"
        data-testid="side-done"
        onClick={() => void archiveSession(s)}
      >
        Done
      </button>
    </GlassSurface>
  );
}

function TitleCapsule({ s, serving }: { s?: SessionInfo; serving: boolean }): JSX.Element {
  const link = conn.value.status === 'open';
  if (!s)
    return (
      <div class="title-capsule glass glass-regular glass-btn glass-capsule static" data-testid="chat-title">
        <span class="title-main">New chat</span>
        {!link && (
          <span class="title-sub st-away">
            <span class="dot warn pulse" />
            {awayLabel(conn.value.status)}
          </span>
        )}
      </div>
    );
  const menu = (e: TargetedMouseEvent<HTMLButtonElement>): void =>
    openMenu(
      e.currentTarget,
      [
        {
          items: [
            { label: 'Rename', icon: 'pencil', onSelect: () => void renameSession(s), testid: 'menu-rename' },
            ...(canSideChat(s)
              ? [
                  {
                    label: 'Side chat',
                    icon: 'split' as const,
                    hint: '/btw',
                    onSelect: () => void startSideChat(s),
                    testid: 'menu-side-chat',
                  },
                ]
              : []),
            // Only in a git repository (absent from older daemons: offered, and the sheet says).
            ...(s.repo === false
              ? []
              : [
                  {
                    label: 'Changes',
                    icon: 'diff' as const,
                    onSelect: () => openChanges(s.id),
                    testid: 'menu-changes',
                  },
                ]),
            // Previews are of this computer's servers only: a chat on a linked one has none. With
            // a server chip showing, the chip is the way in.
            ...(s.machine || serving
              ? []
              : [
                  {
                    label: 'Preview a port',
                    icon: 'globe' as const,
                    onSelect: () => void askPreviewPort(),
                    testid: 'menu-preview-port',
                  },
                ]),
            {
              label: 'Copy last response',
              icon: 'copy',
              onSelect: () => void copyLastResponse(s.id),
              testid: 'menu-copy',
            },
            {
              label: 'Copy folder path',
              icon: 'folder',
              hint: tildify(s.cwd, host.value?.home),
              onSelect: () => void copyText(s.cwd).then((ok) => ok && toast('Copied', 'check')),
            },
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
              label: 'Delete chat',
              icon: 'trash',
              destructive: true,
              onSelect: () => void deleteSession(s),
              testid: 'menu-delete',
            },
          ],
        },
      ],
      { testid: 'chat-menu' },
    );
  return (
    <GlassButton class="title-capsule" onClick={menu} testid="chat-title">
      <span class="title-main">{s.title}</span>
      <span class={`title-sub st-${link ? s.status : 'away'}`} data-link={conn.value.status}>
        {!link ? (
          <span class="dot warn pulse" />
        ) : s.status === 'running' ? (
          <span class="dot ok pulse" />
        ) : s.status === 'waiting' ? (
          <span class="dot warn" />
        ) : null}
        {link
          ? (isCursorChat(s) ? CURSOR_STATUS_LABEL : STATUS_LABEL)[s.status]
          : awayLabel(conn.value.status)}{' '}
        ·{' '}
        {s.machine && (
          <>
            <span class="title-part title-machine" data-testid="chat-machine">
              {s.machine.name}
            </span>
            ·
          </>
        )}
        {s.worktree ? (
          <span class="title-branch" data-testid="chat-branch">
            <Icon name="branch" size={11} stroke={2.4} />
            {/* wandr names every such branch wandr/…: the rest is the part that says something. */}
            <span class="title-part">{s.worktree.branch.replace(/^wandr\//, '')}</span>
          </span>
        ) : (
          <span class="title-part">{s.cwd === host.value?.home ? '~' : basename(s.cwd) || s.cwd}</span>
        )}
      </span>
    </GlassButton>
  );
}

/**
 * The chat pane: a new chat (no `session`) or a session's transcript. The
 * same instance serves both, so sending the first message turns the new
 * chat into its session without the keyboard going down.
 */
export function ChatScreen({ session: s }: { session?: SessionInfo }): JSX.Element {
  const sessionId = s?.id;
  const chat = sessionId ? chatOf(sessionId) : null;
  const scrollRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<ScrollApi>(null);
  const jump = useSignal(false);
  const [text, setText] = useState(() => loadDraft(sessionId ?? 'new'));
  const { left, right } = usePaneButtons();
  // Previews are of this computer's servers only: a chat on a linked one has none.
  const servers = useServers(s && !s.machine ? s.id : undefined);

  useEffect(() => (sessionId ? client.subscribe(sessionId) : undefined), [sessionId]);
  // A new chat: its agents are the ones on the computer now, not when wandr started.
  useEffect(() => {
    if (!sessionId) void refreshHost();
  }, [sessionId]);

  // An answer sent here from a side chat: added to the message box, not sent.
  const insert = composerInsert.value;
  useEffect(() => {
    if (!insert || !sessionId || insert.sessionId !== sessionId) return;
    composerInsert.value = null;
    const next = text.trim() ? `${text.trimEnd()}\n\n${insert.text}` : insert.text;
    setText(next);
    saveDraft(sessionId, next);
    soon(() => screenRef.current?.querySelector<HTMLTextAreaElement>('.composer-input')?.focus());
  }, [insert, sessionId, text]);

  // The transcript scrolls under the floating dock; keep its padding equal to the dock height.
  useEffect(() => {
    const dock = dockRef.current;
    const screen = screenRef.current;
    if (!dock || !screen) return undefined;
    // Written outside the observer callback: the padding resizes the transcript, which has its own
    // observer, and a same-frame chain is reported by WebKit as "ResizeObserver loop" errors.
    let cancel = (): void => undefined;
    const ro = new ResizeObserver(() => {
      cancel();
      cancel = soon(() => screen.style.setProperty('--dock-h', `${dock.offsetHeight}px`), 16);
    });
    ro.observe(dock);
    return () => {
      cancel();
      ro.disconnect();
    };
  }, []);

  const agent = s
    ? agentShortLabel(s, host.value)
    : agentShortLabel({ agent: draft.value.harness }, host.value);
  const loaded = chat?.loaded.value ?? true;
  const first = starting.value;
  const empty = !chat || (loaded && chat.ids.value.length === 0 && chat.pending.value.length === 0);
  // The mods' buttons in the header: the title stays clear of them.
  const actions = s?.kind === 'agent' ? slotCount('chat.actions') : 0;

  return (
    <div
      class={`screen chat-screen${actions > 0 ? ' mod-actions' : ''}`}
      ref={screenRef}
      data-testid="screen-chat"
      data-session-id={sessionId ?? ''}
      data-draft={!s}
      style={actions > 0 ? { '--mod-actions': actions } : undefined}
    >
      <div class="scroll chat-scroll" ref={scrollRef}>
        {!s ? (
          first ? (
            <div class="transcript">
              <PendingBubble p={first} onRetry={retryStart} />
              {first.status === 'sending' && (
                <div class="center-pad">
                  <Spinner size={18} />
                </div>
              )}
            </div>
          ) : (
            <NewChatEmpty
              onAgent={() =>
                soon(() => screenRef.current?.querySelector<HTMLTextAreaElement>('.composer-input')?.focus())
              }
            />
          )
        ) : !loaded ? (
          <div class="center-pad">
            <Spinner size={22} />
          </div>
        ) : empty && s.parentId !== undefined ? (
          <div class="chat-empty" data-testid="side-empty">
            <Icon name="split" size={40} />
            <h2>Side chat</h2>
            <p>
              Ask about “{sessionById(s.parentId)?.title ?? 'that chat'}”. It knows that chat as it was just
              now, and nothing here changes it.
            </p>
          </div>
        ) : empty ? (
          <div class="chat-empty">
            <Glyph kind="app" size={58} />
            <h2>{s.title}</h2>
            <p>
              in <code class="cmd">{tildify(s.cwd, host.value?.home)}</code>
            </p>
          </div>
        ) : (
          <Transcript
            key={s.id}
            chat={chat}
            sessionId={s.id}
            agent={agent}
            apiRef={apiRef}
            scrollRef={scrollRef}
            jump={jump}
            running={s.status === 'running'}
          />
        )}
      </div>
      <TopBar
        fade
        left={left}
        titleSlot={<TitleCapsule s={s} serving={servers.length > 0} />}
        right={
          s?.kind === 'agent' && actions > 0 ? (
            <>
              <ModSlot slot="chat.actions" props={{ chat: chatInfo(s) }} />
              {right}
            </>
          ) : (
            right
          )
        }
      />
      <button
        type="button"
        class={`jump glass glass-regular ${jump.value ? 'show' : ''}`}
        onClick={() => apiRef.current?.toBottom(true)}
        aria-label="Jump to latest"
        aria-hidden={!jump.value}
        tabIndex={jump.value ? 0 : -1}
        data-testid="jump-latest"
      >
        <Icon name="arrowDown" size={18} stroke={2.4} />
      </button>
      <div class="dock" ref={dockRef}>
        {s?.parentId !== undefined && <SideChatBar s={s} parentId={s.parentId} />}
        {s && <AskBar sessionId={s.id} agent={agent} />}
        {chat && <RunningStrip chat={chat} servers={servers} />}
        <Composer
          session={s}
          text={text}
          setText={setText}
          onSent={() => soon(() => apiRef.current?.toBottom(true))}
        />
      </div>
    </div>
  );
}

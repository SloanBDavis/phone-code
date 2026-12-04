# Mods

A mod adds to wandr without changing wandr: an agent, slash commands, tools for agents, rules for approvals, hooks on every turn, a theme. Mods keep working when wandr updates. What a mod adds shows on every device: its agents, commands and theme are on your phone too.

```sh
wandr mod new my-mod                  # a working mod to start from, installed and on
wandr mod add ./my-mod                # install a folder (a copy)
wandr mod add https://github.com/you/my-mod   # or clone a repository
wandr mod list
```

This page is the reference for writing one. To use mods, see the [guide](guide.md#mods).

- [What a mod is](#what-a-mod-is)
- [mod.json](#modjson)
- [Agents without code](#agents-without-code)
- [Daemon code](#daemon-code)
- [The API, version 1](#the-api-version-1)
- [Themes](#themes)
- [Compatibility](#compatibility)
- [When something goes wrong](#when-something-goes-wrong)
- [Safety](#safety)
- [The CLI](#the-cli)

## What a mod is

A folder with a `mod.json`. Installed, it lives in `~/.wandr/mods/<id>/` (or `$WANDR_HOME/mods/<id>/`):

```
my-mod/
  mod.json          what it is, which API it needs, what it adds
  daemon.ts         code wandr runs (optional)
  theme.css         a stylesheet for the app (optional)
```

A mod can be any of these at once: agents listed in its manifest (no code), daemon code that uses the API, a theme.

## mod.json

```json
{
  "id": "acme",
  "name": "Acme",
  "version": "1.2.0",
  "description": "The Acme agent, and /ticket to start on a ticket.",
  "api": "^1",
  "harnesses": [{ "id": "acme", "name": "Acme Agent", "command": "acme", "args": ["--acp"] }],
  "daemon": "daemon.ts",
  "theme": "theme.css"
}
```

| Key           | Required | What                                                                                                                                                                   |
| ------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | yes      | Lowercase letters, digits, `.`, `_`, `-` (64 at most). The folder it is installed in has this name.                                                                    |
| `name`        | yes      | Shown in Settings and the CLI.                                                                                                                                         |
| `version`     | yes      | The mod's own version, like `1.2.0`.                                                                                                                                   |
| `description` | no       | One or two sentences.                                                                                                                                                  |
| `api`         | yes      | The [mod API](#compatibility) versions it works with: a semver range, almost always `^1`. A wandr that has no version in the range does not load the mod and says why. |
| `harnesses`   | no       | [Agents without code](#agents-without-code).                                                                                                                           |
| `daemon`      | no       | A `.ts`, `.mts`, `.js` or `.mjs` file in the mod's folder: its [code](#daemon-code).                                                                                   |
| `theme`       | no       | A `.css` file in the mod's folder: its [theme](#themes).                                                                                                               |

A mod must add something: harnesses, code or a theme. Paths are relative to the mod's folder and must stay inside it. Keys wandr does not know are ignored.

## Agents without code

Any agent that speaks the [Agent Client Protocol](https://github.com/agentclientprotocol/agent-client-protocol) needs no code: list it under `harnesses`, in the same shape as an `agents.json` entry.

```json
"harnesses": [
  {
    "id": "acme",
    "name": "Acme Agent",
    "command": "acme",
    "args": ["--acp"],
    "env": { "ACME_QUIET": "1" },
    "monogram": "Ac",
    "versionArgs": ["--version"]
  }
]
```

- `id` and `command` are required: the command is a program on your PATH, an absolute path, or `./something` in the mod's folder. `name` is what the picker shows (the id when absent).
- `args`, `env`: how to start it. `versionArgs`: what prints its version (default `--version`, `null` for none). `monogram`: two letters for its glyph.
- `WANDR_<ID>_BIN` (for `acme`: `WANDR_ACME_BIN`) runs another binary in its place, as for the agents built into wandr.
- Its id must not be the id of an agent wandr has (`claude`, `codex`, `gemini`, …), one in `agents.json`, or another mod's. If it is, the mod is not loaded and says why.

It then works like the ACP agents built into wandr: models, modes, approvals, questions, slash commands and resuming come from the agent.

## Daemon code

The `daemon` file runs inside wandr's process on your computer. wandr runs TypeScript itself: no build step. It must export a function named `activate`:

```ts
import type { Wandr } from './wandr-mod-api.ts';

export function activate(wandr: Wandr) {
  wandr.command({
    name: 'ticket',
    description: 'Start on a ticket',
    argumentHint: '<id>',
    run: ({ args }) => ({ send: `Read ticket ${args} in TICKETS.md and make a plan.` }),
  });

  // Optional: undo what activate started (timers, servers).
  return () => {};
}
```

- `activate` is a named export (not `export default`). It may be `async`; wandr waits up to 10 seconds for it. What it returns, if it is a function, is called when the mod stops: switched off, removed, or wandr quits.
- `wandr mod new` writes `wandr-mod-api.ts` next to `daemon.ts`: the API's types, for your editor. Import them with `import type`, so the file is never loaded. The same types are in the `@wandr/mod-api` package of wandr's repository.
- Your code can import Node and Bun modules, and files of its own folder. A `node_modules` folder in the mod works too; wandr installs nothing.
- wandr loads a mod's code once per run. After you change it, restart wandr: until then Settings and `wandr mod list` say so. Switching a mod off and on again, or a change to its `mod.json` or theme, takes effect at once.

## The API, version 1

Everything a mod can use is the `wandr` object `activate` gets. Its types: [packages/mod-api/src/index.ts](../packages/mod-api/src/index.ts). Anything else you can reach from a mod's code is not part of the API and may change in any release.

Everything a mod adds through it goes away when the mod stops.

### About the mod

| Property        | What                                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wandr.api`     | The API version given to the mod, e.g. `"1.0.0"`.                                                                                                    |
| `wandr.version` | wandr's version, for messages. Decide what to use by `api`, not by this.                                                                             |
| `wandr.mod`     | `{ id, dir }`: the mod's id and the folder it is installed in.                                                                                       |
| `wandr.dataDir` | A folder for the mod's own files: `~/.wandr/mod-data/<id>/`. Kept when wandr or the mod updates, and when the mod is removed (`--purge` deletes it). |
| `wandr.log`     | `info`, `warn`, `error`: to wandr's log, marked with the mod's id.                                                                                   |

### Slash commands

```ts
wandr.command({
  name: 'standup',
  description: 'What I did since yesterday',
  run: async ({ chatId, agent, cwd, args }) => {
    const log = await gitLog(cwd);
    return { send: `Write my standup from these commits:\n${log}` };
  },
});
```

A command is offered in the `/` menu of every chat, with every agent, under "Mods". It runs on the computer when a message starting with `/name` is sent, before the agent sees anything. `run` returns:

- `{ send: 'text' }`: the agent gets this text as the message; the chat shows what you typed.
- `{ note: 'text' }`: shown in the chat; the agent gets nothing.
- nothing: the agent gets nothing.

A command that throws, or takes longer than 30 seconds, shows its error in the chat. A mod's command with the name of an agent's own command takes its place.

### Approvals

```ts
wandr.permissions((ask) => {
  if (ask.command?.startsWith('npm test')) return 'allow';
  if (ask.command?.includes('rm -rf /')) return 'deny';
  return undefined; // ask me
});
```

Asked before you are, whenever an agent wants approval, for every agent. `ask` has `chatId`, `agent`, `cwd`, `tool` ("Bash", "Edit", …), `title`, `command` (for a shell command) and `input`. Return `'allow'` or `'deny'` to decide, or `undefined` to leave it to you. The chat shows that the mod decided: "Allowed Bash `npm test` by Acme".

With several mods, the first answer wins, in the order of the mods' ids. A policy that throws or takes longer than 5 seconds leaves it to you.

### Turn hooks

```ts
wandr.on('turnStart', ({ chatId, agent, cwd, text }) => { … });
wandr.on('turnEnd', ({ chatId, agent, cwd, outcome, error, reply, durationMs }) => { … });
```

`turnStart`: a message goes to a chat's agent (`text` is what the agent gets). `turnEnd`: the turn ended, `outcome` is `completed`, `interrupted` or `error`; `reply` is the agent's last message in it. Hooks are not awaited: they cannot hold a turn up. They are plain data: changing them changes nothing.

### Tools for agents

```ts
wandr.tools({ name: 'notes', command: 'notes-mcp', args: ['--stdio'], env: { NOTES_DIR: wandr.dataDir } });
```

A stdio [MCP](https://modelcontextprotocol.io) server for the chats of every agent that takes MCP servers from wandr: Claude Code, and harnesses made with the kit below (in `context.tools`). The agent starts it. A chat whose agent already runs gets it when the agent next starts.

### Agents with code: the harness kit

For an agent that does not speak ACP (an HTTP API, a library, a CLI with its own protocol), the harness kit turns your code into an agent of the picker:

```ts
wandr.harness({
  id: 'acme',
  name: 'Acme Agent',
  monogram: 'Ac',
  models: [
    { id: 'fast', name: 'Fast', default: true },
    { id: 'deep', name: 'Deep' },
  ],
  detect: async () => ({ available: await signedIn(), setupHint: 'Run: acme login' }),
  async start({ cwd, model, resumeId, tools, emit }) {
    const conversation = await acme.open({ cwd, model, resume: resumeId });
    emit.sessionId(conversation.id); // given back as resumeId after a restart
    return {
      async send(text) {
        for await (const event of conversation.ask(text)) {
          if (event.type === 'text') emit.text(event.delta);
          if (event.type === 'run') {
            if ((await emit.permission({ tool: 'Bash', title: event.command, input: event })) === 'deny')
              continue;
            const call = emit.tool({ name: 'Bash', input: { command: event.command } });
            call.finish({ output: await event.run() });
          }
        }
      }, // the turn ends when send returns (failed if it throws)
      interrupt: () => conversation.cancel(),
      setModel: (m) => conversation.setModel(m),
      dispose: () => conversation.close(),
    };
  },
});
```

`start` runs for each chat when its first message is sent (and after wandr restarts, with the `resumeId` it reported). One `send` is one turn; the next message comes after it. `emit` tells the chat what happens:

| `emit.`                                                  | Shows                                                                                                                                                                             |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text(chunk)`                                            | The reply, streaming.                                                                                                                                                             |
| `thinking(chunk)`                                        | Its reasoning, streaming.                                                                                                                                                         |
| `tool({ name, title, input })`                           | A tool call. Returns a handle: `update({ output, title })`, `finish({ status, output })`. `Bash` with `input.command`, and `Read`/`Write`/`Edit` with `input.path`, show as such. |
| `permission({ tool, title, input })`                     | An approval (mods' policies first). Resolves `'allow'` or `'deny'`.                                                                                                               |
| `question([{ question, options, header, multiSelect }])` | A question card. Resolves with the answers by question text, or `undefined` if the turn was stopped.                                                                              |
| `sessionId(id)`                                          | Its id for this conversation, given back as `resumeId`.                                                                                                                           |
| `error(message)`                                         | An error in the chat; the turn goes on.                                                                                                                                           |
| `done(error?)`                                           | Ends the turn now.                                                                                                                                                                |

wandr keeps the transcript: a resumed conversation need not be replayed. When a harness throws or hangs, only its own chats are affected.

## Themes

A theme is a stylesheet the app loads after its own, on every device, while the mod is on. It changes wandr's design tokens:

```css
:root[data-theme='dark'] {
  --ink: #a78bfa;
  --bg: #0c0a1a;
  --cell: #17142b;
}
:root[data-theme='light'] {
  --ink: #6d28d9;
}
```

Write the selectors as above (`:root[data-theme='dark']`, `:root[data-theme='light']`, or `:root[data-theme]` for both): they are what the app's own tokens use.

These tokens are the API, in API 1:

| Token                                                          | What                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------- |
| `--bg`, `--bg-elevated`, `--bg-grouped`                        | Backgrounds: the page, raised surfaces, grouped lists.    |
| `--cell`, `--cell-pressed`, `--card`, `--card-border`          | List rows and cards.                                      |
| `--ink`, `--on-ink`                                            | The accent: primary buttons, switches, links; text on it. |
| `--label`, `--label-2`, `--label-3`                            | Text, from strongest to quietest.                         |
| `--chip`, `--chip-pressed`, `--fill`, `--fill-2`, `--fill-3`   | Quiet control fills.                                      |
| `--sep`, `--hairline`                                          | Separators and edges.                                     |
| `--attention`, `--attention-soft`, `--danger`, `--danger-soft` | Needs you; errors and destructive actions.                |
| `--bubble`, `--bubble-text`                                    | Your messages.                                            |
| `--code-bg`, `--inline-code`                                   | Code blocks and inline code.                              |
| `--font`, `--mono`                                             | The text and code fonts.                                  |

Other rules work, but the app's class names are not part of the API: they may change in any release. A theme is served at `/mods/<id>/theme.css` and is never cached. Fonts or images it uses must be data URLs or on the web.

## Compatibility

The mod API has its own version, separate from wandr's: this wandr gives API **1.0.0**. A mod says which versions it works with in `api`, a semver range.

- Within a major version (1.x), the API only grows: new functions and new optional fields. A mod written for 1.0 runs on every wandr that has API 1.
- A breaking change means API 2. wandr then gives API 1 alongside it to the mods that ask for it; stopping that is announced in the release notes at least one release ahead.
- A mod asking for a version this wandr does not have (`"api": "^2"` here) is not loaded, and Settings says why: update wandr, or use a version of the mod made for it.
- What is not in [the API's types](../packages/mod-api/src/index.ts) or the [token table](#themes) is not promised. Nor is `wandr.version`: check `wandr.api` if you must.

A mod's data folder (`~/.wandr/mod-data/<id>/`) and its switched-off state are kept across updates of wandr and of the mod.

## When something goes wrong

A mod that cannot start is switched off for this run, and wandr and the other mods carry on. Settings → Mods and `wandr mod list` show why:

- its `mod.json` is not valid (says what is wrong);
- it asks for an API version this wandr does not have;
- one of its agents' ids is taken;
- `activate` threw, or took longer than 10 seconds.

Switching it off and on again (or `wandr mod enable <id>`) tries again. While a mod runs, errors in its hooks, commands, policies and harness callbacks are caught, logged and counted: Settings shows how many and the last one. A command's error shows in the chat; a policy's error leaves the approval to you; a harness's error fails its own turn.

## Safety

A mod's code runs inside wandr on your computer, as you: it can read your files, run commands and use your accounts, like any program you install. An agent from a manifest runs as you too. Add only mods you trust, and read what `wandr mod add` says a mod adds before you confirm.

- **Only on the computer.** Mods are installed and removed with the `wandr mod` command, in a terminal on the computer. Nothing reaches the computer over the network to add or remove one: not a paired phone, not a linked computer.
- **Switched only on the computer.** A paired phone sees the list of mods, what each adds and whether it runs, but cannot switch one on or off: the switches are only in wandr opened on the computer itself (the Mac app, or `http://localhost:7777` in a browser there). A mod can run anything as you; a phone that can switch one on could get past what the phone is otherwise allowed. wandr tells the computer apart by the connection: it comes from the computer itself, to a local address, through no proxy (Tailscale, a tunnel or a reverse proxy add headers that say so).
- A theme can restyle the app but not run code: it is a stylesheet.

## The CLI

```
wandr mod list                     the installed mods, and what each adds
wandr mod add <folder | git URL>   install a mod: a copy of the folder, or a clone (git clone --depth 1)
wandr mod add --link <folder>      install a folder you work on, as it is (a link, not a copy)
wandr mod enable <id>              switch a mod on
wandr mod disable <id>             switch a mod off
wandr mod remove <id>              uninstall it; what it saved stays unless --purge
wandr mod new <id>                 make a new mod to start from, installed and on
```

`add` checks the mod, says what it adds, and asks before installing (`--yes` skips the question). Adding a mod that is installed already replaces it, and keeps what it saved. While wandr runs, each change takes effect at once; otherwise when wandr starts. Which mods are switched off is kept in `~/.wandr/mods.json`.

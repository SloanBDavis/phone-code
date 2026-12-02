<p align="center">
  <img src="packages/web/public/icons/icon.svg" alt="wandr" width="96">
</p>

<h1 align="center">wandr</h1>

<p align="center">
  <b>Your coding agents, in your pocket.</b><br>
  Claude Code, Codex, Antigravity and more, as a simple chat app on your phone and your Mac.<br>
  The agents keep running on your own computer, so you can walk away from your desk.
</p>

<p align="center">
  <img src="docs/screenshots/phones.png" alt="wandr on a phone: your chats with the ones that need you first, an agent at work, an approval, and a new chat" width="840">
</p>

<p align="center">
  <img src="docs/screenshots/desktop.png" alt="wandr on a computer: the sidebar and three chats tiled side by side" width="760">
</p>

Free and open source. No account, no wandr server: your code and your chats stay on your computer.

## Get started

**1. Install it on your computer** (Mac or Linux):

```sh
curl -fsSL https://raw.githubusercontent.com/SloanBDavis/wandr/main/install.sh | sh
```

On a Mac it asks whether you want the Mac app, the `wandr` command, or both. Pick the app if you're not sure: it has everything inside.

**2. Start it.** Open **Wandr** from your Applications, or run `wandr` in a terminal.

**3. Pair your phone.** Click the QR-code button in the Mac app (or look at the terminal) and scan the code with your phone's camera. On an iPhone, tap Share, then **Add to Home Screen** to keep it like an app.

That's it. Pick an agent, type a message and send.

> You need at least one coding agent installed and signed in on the computer, for example [Claude Code](https://claude.com/claude-code). wandr uses the agents you already have, with your own accounts.

## What you can do

- **Chat with any agent** on your computer. Pick the agent, model, thinking level, mode and folder on the bar, then send.
- **Approve or deny** what the agent wants to do with one tap, and answer its questions. Chats that need you come first, with a notification.
- **Keep sending while it works.** Messages wait in a queue above the message box, where you can take them back, and go out when the agent can take one. After a turn you stop, or one that fails, they wait for you.
- **Watch the work:** answers in Markdown with code and Mermaid diagrams, commands with their output, edits as diffs, and how full the model's context is.
- **Follow sub-agents and background commands** while they run, each as a compact card you can open.
- **Send photos, screenshots and files** to the agent; open any image full screen, zoom in and copy it.
- **Pick up any past chat,** including the ones you started at the computer, from every agent.
- **Follow your Cursor chats** from the Cursor desktop app and reply when a turn ends.
- **Open a real terminal** when you need one.
- **On a computer:** tile several chats side by side, drag them around, and do everything from the keyboard (⌘/ lists the shortcuts).

Want to look before installing? The app has a built-in demo: tap **Try the demo** on its first screen.

## Works with

| Agent                                                                | Status                                                                                                          |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [Claude Code](https://claude.com/claude-code)                        | Works, the most tested                                                                                          |
| [Antigravity](https://github.com/google-antigravity/antigravity-cli) | Works                                                                                                           |
| [Codex](https://github.com/openai/codex)                             | Works                                                                                                           |
| [Pi](https://pi.dev)                                                 | Experimental                                                                                                    |
| Gemini CLI, OpenCode, Qwen Code                                      | Experimental, through the [Agent Client Protocol](https://github.com/agentclientprotocol/agent-client-protocol) |
| Cursor (desktop app)                                                 | Follow its chats and reply when a turn ends                                                                     |

Any other agent that speaks the Agent Client Protocol can be added in a line of JSON. Details on each: [agent support](docs/guide.md#agent-support).

## How it works

```mermaid
flowchart LR
  Phone["Your phone"] <-- "private, encrypted link" --> PC["Your computer<br/>(wandr)"]
  Mac["The Mac app"] <--> PC
  PC --> A["Claude Code"]
  PC --> B["Codex"]
  PC --> C["Other agents"]
  PC --> D["Terminal"]
```

wandr runs on your computer and starts the agents there, in your folders, with your accounts. Your phone is just the screen.

## Connecting your phone

Your phone has to be able to reach your computer. Pick one:

|                             | Works        | Encrypted | What to do                                                                                                                                                                             |
| --------------------------- | ------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tailscale** (recommended) | Anywhere     | Yes       | Install [Tailscale](https://tailscale.com/download) on the computer and the phone, sign in to both, then run `wandr setup` once; it walks you through the one-time Tailscale settings. |
| **Same Wi-Fi**              | Only at home | No        | Run `wandr --insecure`. Fine to try it out on a network you trust. No notifications.                                                                                                   |

Not sure which applies, or something is not working? Run `wandr setup`. It checks your computer and tells you the one next step.

## The apps

- **On your phone:** the web app, from the QR code. Add it to your Home Screen and it works like an app, with notifications.
- **On your Mac:** the Mac app (Apple silicon, macOS 26 or newer). It is the hub: it runs wandr for you, pairs your phones, and shows your chats in a tiled workspace.
- **Native iPhone app:** there is one too, which you build yourself with Xcode. See [apple/README.md](apple/README.md).

## Updates

- **The Mac app** tells you when a new version is out, or choose **Wandr > Check for Updates…**. It downloads it and reopens. On a Mac with the app, the `wandr` command is the app's own, so it updates too.
- **The command on its own** (Linux, or a Mac without the app): `wandr update`. When a newer version is out, `wandr` also offers it when it starts.
- **Beta versions** get new features first: turn on **Beta versions** in the Mac app's Settings, or run `wandr update --beta`. See [Beta versions](docs/guide.md#beta-versions).

wandr was called phone-code before 0.6.0. Updating from phone-code moves everything over by itself; see [Updating from phone-code](docs/guide.md#updating-from-phone-code).

## More

- [Guide](docs/guide.md): all commands and options, connection details, features, agent support, how it is built
- [Mac and iPhone app](apple/README.md): building the native apps from source
- [Security](SECURITY.md): what is protected, what is not, and what has been formally checked
- [Contributing](CONTRIBUTING.md): building from source and running the tests
- [Protocol](docs/protocol.md): how the phone and the computer talk

MIT licensed.

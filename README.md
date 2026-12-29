<img src="web/logo.svg" width="96" alt="">

# herdr-core-UI

**English** | [简体中文](README.zh-CN.md)

A light, fast web client for [herdr-core](https://github.com/herdrdev/herdr) (`hc`). It shows the coding agents running in your terminals (Claude Code, Codex, OpenCode, Antigravity) as readable chats in the browser, and lets you answer them from there.

One Rust program of about 10 MB with the page inside it, using around 20 MB of memory. It is made for slow links: over an SSH tunnel with 230 ms round trips and 13 KB/s, the first visit shows the list in about 4 seconds and later ones in about 0.2.

`Samaritan` is its name in the source: the program, its settings and its service are called `samaritan`. The name on the page is yours to choose.

## Features

- **Live list** of every terminal, grouped by agent, with its state: working, waiting, idle, done.
- **Chat view**: the terminal's screen as Markdown with tables, highlighted code and KaTeX formulas. Tool calls fold into one line, or can be hidden altogether.
- **Whole conversation**: earlier turns come from the session records the agents keep, so history goes back to the first prompt. The turn list on the right jumps to any of them.
- **Terminal view**: the real terminal (xterm.js) with IME, paste, colours and mouse.
- **Plan limits**: what is left of your Claude, Codex, Antigravity and OpenCode Go plans.
- **Actions**: send, stop, answer a blocked prompt, rename, keep, kill, remove, start a new agent.
- **Message queue**: what you send while the agent is busy waits above the field, where it can be edited, deleted or sent now, and goes out one message a turn, also with the page closed. It is kept in `~/.local/state/samaritan/`, readable by you only.
- **Interface** in English, 中文 and Español; light, dark and eye-care themes; works on narrow screens.

## Requirements

| To | You need |
| --- | --- |
| Run | Linux, and `herdr-core` on the `PATH` with its core running (tested with hc 0.1.20) |
| Build | [Rust](https://rustup.rs) (tested with 1.101), a C compiler (for the bundled SQLite), [Bun](https://bun.sh) (tested with 1.4) |
| Run the browser tests | Node.js 20 or later, and Chromium for Playwright |

The agents are optional: each shows up when it runs in a terminal.

## Install

```bash
git clone <this repository> ~/herdr-core-UI
cd ~/herdr-core-UI
./build.sh
./samaritan
```

Then open <http://127.0.0.1:8623>. The first build takes several minutes. `build.sh` installs the build tools listed in `package.json` by itself.

### As a service

```bash
mkdir -p ~/.config/systemd/user
cp samaritan.service ~/.config/systemd/user/     # adjust its paths if you cloned elsewhere
systemctl --user daemon-reload
systemctl --user enable --now samaritan
loginctl enable-linger "$USER"                   # optional: keep it running after you log out
```

`PATH` in the service must include the folders of `herdr-core` and of the agents you want to start.

### From another computer

```bash
ssh -L 8623:127.0.0.1:8623 you@server
```

and open <http://127.0.0.1:8623> there. Keep the port number the same on both sides: the server only answers to its own address.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `SAMARITAN_PORT` | `8623` | port |
| `SAMARITAN_HOST` | `127.0.0.1` | address to listen on; see Security first |
| `SAMARITAN_HC` | `herdr-core` | the hc program |
| `SAMARITAN_NAME` | `herdr-core-UI` | the name shown on the page |
| `SAMARITAN_SEND_KEY` | `enter` | what sends a message: `enter`, `shift` (Shift+Enter) or `ctrl` (Ctrl/⌘+Enter); with the last two Enter starts a new line |
| `SAMARITAN_OPENCODE_ACCOUNT` | | the account to show for OpenCode, whose API key does not say whose it is |

`CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_DATA_HOME` are respected, as the agents themselves do. Language, theme, what the chat shows, the key that sends and the name are set on the page (⚙) and kept in the browser; a name set there goes before `SAMARITAN_NAME`. To change the logo, replace `web/logo.svg` and build again.

## Security

**There is no login.** Anyone who can reach the port can type into your terminals, start and kill programs as your user, and read your plan limits. It therefore listens on this computer only, and refuses requests that come from other sites. Do not expose the port to a network; use an SSH tunnel or `tailscale serve`.

What it reads on your computer, never changing it:

- the agents' session records, for the chat;
- the sign-ins of Claude Code, Codex and OpenCode, to ask each maker's own server for your plan limits. They are sent nowhere else, never refreshed, and never logged or given to the page. For Antigravity it runs `agy --print /usage`.

Account e-mail addresses are hidden. The eye at the top of the limits panel (sidebar footer) shows, beside each plan, the address that agent is signed in with on this computer. Only a page set so receives them; they are never in the HTTP API, the log, or the browser's storage. Hide them again before taking a screenshot.

The addresses used for plan limits are not documented by their makers and may stop working at any time.

## How it works

```
browser ── one WebSocket (compressed) ── samaritan ── herdr-core connect ── your terminals
                                             └── session records, plan limits
```

| Path | What it holds |
| --- | --- |
| `src/main.rs`, `src/web.rs` | the program, its HTTP API, request checks |
| `src/hc.rs`, `src/core.rs` | the connection to herdr-core: calls, events, terminal streams |
| `src/live.rs` | the page's WebSocket |
| `src/sources.rs` | the agents' session records: turns, answers, models |
| `src/queue.rs` | the messages that wait for a busy agent |
| `src/usage.rs` | plan limits |
| `src/agents.rs` | the known agents |
| `web/chat.js` | reads each agent's screen, joins it with the record, draws the chat |
| `web/app.js`, `web/app.css`, `web/i18n.js`, `web/sw.js` | the page, its styles, its languages, its service worker |
| `build.ts`, `build.rs` | pack the page into the program |
| `vendor/`, `fonts/` | the page's libraries and fonts; `fetch-vendor.sh` restores them |

The record says which turns there were; the screen says what is going on now. `compose` in `web/chat.js` puts the two together.

## Development

```bash
./build.sh                               # page and program
./build.sh --page                        # the page alone, into dist/
cargo test --release                     # after a build: unit tests
node tests/parse.mjs                     # the screen parser alone: no browser, no server
node tests/queue.mjs                     # the message queue, in an hc session of its own with a stand-in agent
bunx playwright-core install chromium    # once, for the two tests below
node tests/check.mjs [folder]            # looks only; with an existing folder, saves pictures there
node tests/full.mjs                      # types and sends through a simulated slow link
```

The page is packed into the program, so a change shows after a build and a restart. To try one beside a running service: `SAMARITAN_PORT=8624 ./samaritan`, and `P=8624` before a test.

`check.mjs` opens every live terminal but types nothing. Its pictures show your conversations: do not publish them. `full.mjs` starts a shell and a Claude Code, both named `throwaway-test`, and removes them at the end. It needs a folder Claude Code already trusts: the one above the repository, or `CWD=<folder>`.

**To add an agent**: a row in `AGENTS` (`src/agents.rs`), its screen's dialect in `DIALECTS` (`web/chat.js`), its logo in `web/marks.js`, and, if its plan is read, its entry in `AGENT_PROVIDER` (`web/app.js`).

## Troubleshooting

Start with `curl -s 127.0.0.1:8623/api/health` and `journalctl --user -u samaritan -n 50`.

`curl -s '127.0.0.1:8623/api/terminal/<t>/read?lines=400'` returns what the chat is made from: `text` (screen), `messages` (recorded answers) and `prompts` (recorded turns). Wrong there: look in `src/`. Right there but wrong on the page: look in `web/`.

| What you see | Likely cause |
| --- | --- |
| *herdr-core unavailable* | the core is not running: try `herdr-core ls` |
| 403 for every request | the port in the browser differs from `SAMARITAN_PORT` |
| An agent cannot be started | its folder is not in the service's `PATH` |
| Early history is missing | the agent's record was not found: `Reader` in `src/sources.rs` |
| Turns repeated or split wrongly | the agent changed its screen or record format after an update: its dialect in `web/chat.js`, `from_line` in `src/sources.rs` |
| Limits say the sign-in expired | open that agent once, so that it renews its own sign-in |
| Limits of one plan keep failing | its address changed: that plan's function in `src/usage.rs` |
| A change does not show | build, restart, then reload the page |

An update of an agent is the likeliest thing to break the chat.

**Known limits**: earlier tool calls show one line, without their output. An agent without a session record shows only what its terminal still holds. The terminal view goes back only as far as the terminal does.

## Licence

[MIT](LICENSE). Third-party parts keep their own licences: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Credits

The look and the reading of plan limits follow [Ovis](https://github.com/devswha/ovis).

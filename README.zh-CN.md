<img src="web/logo.svg" width="96" alt="">

# herdr-core-UI

[English](README.md) | **简体中文**

[herdr-core](https://github.com/herdrdev/herdr)（`hc`）的轻量网页客户端。它把终端里运行的编程 Agent（Claude Code、Codex、OpenCode、Antigravity）在浏览器中显示为易读的对话，并可以直接在网页上回复它们。

整个程序是一个约 10 MB 的 Rust 可执行文件，网页已打包在内，运行时占用约 20 MB 内存。它针对慢速网络做了优化：在往返 230 ms、13 KB/s 的 SSH 隧道下，首次打开约 4 秒显示列表，之后约 0.2 秒。

`Samaritan` 是它在源码中的名称：程序文件、环境变量和服务都叫 `samaritan`。网页上显示的名称可以自定义。

## 功能

- **实时列表**：按 Agent 分组显示所有终端及其状态（工作中、等待、空闲、完成）。
- **对话视图**：把终端画面渲染为 Markdown，支持表格、代码高亮和 KaTeX 公式。工具调用折叠为一行，也可以完全隐藏。
- **完整历史**：较早的轮次取自 Agent 自己保存的会话记录，可以一直翻到第一句提问；点击右侧的轮次列表可直接跳转。
- **终端视图**：真正的终端（xterm.js），支持输入法、粘贴、颜色和鼠标。
- **套餐额度**：显示 Claude、Codex、Antigravity 和 OpenCode Go 套餐的剩余额度。
- **操作**：发送、停止、回答等待确认的提示、重命名、保留、终止、移除、新建 Agent。
- **消息排队**：Agent 忙碌时发送的消息会排在输入框上方，可以修改、删除或立即发送；每轮发出一条，关闭网页后也会继续。队列保存在 `~/.local/state/samaritan/`，仅自己可读。
- **界面**：支持中文、English、Español；有浅色、深色和护眼主题；适配窄屏。

## 环境要求

| 用途 | 需要 |
| --- | --- |
| 运行 | Linux；`herdr-core` 在 `PATH` 中，且 core 正在运行（已在 hc 0.1.20 上测试） |
| 构建 | [Rust](https://rustup.rs)（已在 1.101 上测试）、C 编译器（用于内置的 SQLite）、[Bun](https://bun.sh)（已在 1.4 上测试） |
| 运行浏览器测试 | Node.js 20 或更高版本，以及 Playwright 使用的 Chromium |

各个 Agent 都不是必需的：在终端里运行了哪个，就显示哪个。

## 安装

```bash
git clone <本仓库地址> ~/herdr-core-UI
cd ~/herdr-core-UI
./build.sh
./samaritan
```

然后打开 <http://127.0.0.1:8623>。首次构建需要几分钟；`build.sh` 会自动安装 `package.json` 中列出的构建工具。

### 作为服务运行

```bash
mkdir -p ~/.config/systemd/user
cp samaritan.service ~/.config/systemd/user/     # 如果克隆到了别处，请修改其中的路径
systemctl --user daemon-reload
systemctl --user enable --now samaritan
loginctl enable-linger "$USER"                   # 可选：退出登录后继续运行
```

服务文件中的 `PATH` 必须包含 `herdr-core` 以及你想启动的各个 Agent 所在的目录。

### 从另一台电脑访问

```bash
ssh -L 8623:127.0.0.1:8623 you@server
```

然后在那台电脑上打开 <http://127.0.0.1:8623>。两端的端口号必须一致，因为服务只响应它自己的地址。

## 设置

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `SAMARITAN_PORT` | `8623` | 端口 |
| `SAMARITAN_HOST` | `127.0.0.1` | 监听地址；修改前请先看“安全”一节 |
| `SAMARITAN_HC` | `herdr-core` | hc 程序 |
| `SAMARITAN_NAME` | `herdr-core-UI` | 网页上显示的名称 |
| `SAMARITAN_SEND_KEY` | `enter` | 发送消息的按键：`enter`、`shift`（Shift+Enter）或 `ctrl`（Ctrl/⌘+Enter）；后两种情况下 Enter 换行 |
| `SAMARITAN_OPENCODE_ACCOUNT` | | OpenCode 显示的账号；它的 API key 不包含账号信息，需要手动填写 |

与各 Agent 一样，程序也遵循 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 和 `XDG_DATA_HOME`。语言、主题、对话显示方式、发送按键和界面名称在网页的 ⚙ 中设置，保存在浏览器里；在那里设置的名称优先于 `SAMARITAN_NAME`。想更换 logo，替换 `web/logo.svg` 后重新构建即可。

## 安全

**程序没有登录验证。** 任何能访问该端口的人，都可以在你的终端里输入、以你的用户身份启动和终止程序，并查看你的套餐额度。因此它默认只监听本机，并拒绝来自其他网站的请求。请不要把端口暴露到网络上；需要远程访问时，请使用 SSH 隧道或 `tailscale serve`。

它会读取本机的以下内容，但不会修改：

- 各 Agent 的会话记录，用于显示对话；
- Claude Code、Codex 和 OpenCode 的登录凭据，用于向各厂商自己的服务器查询套餐额度。凭据不会发往其他任何地方，不会被刷新，不会写入日志，也不会传给网页。Antigravity 的额度通过运行 `agy --print /usage` 获取。

账号邮箱默认隐藏。点击额度面板（侧栏底部）标题栏的眼睛图标后，每个套餐旁会显示该 Agent 在本机登录所用的邮箱。只有这样设置的页面才会收到邮箱；它不会出现在 HTTP API、日志或浏览器存储中。截图前请改回隐藏。

查询额度所用的接口没有官方文档，随时可能失效。

## 工作原理

```
浏览器 ── 一条 WebSocket（压缩） ── samaritan ── herdr-core connect ── 你的终端
                                       └── 会话记录、套餐额度
```

| 路径 | 内容 |
| --- | --- |
| `src/main.rs`、`src/web.rs` | 主程序、HTTP API、请求校验 |
| `src/hc.rs`、`src/core.rs` | 与 herdr-core 的连接：调用、事件、终端数据流 |
| `src/live.rs` | 网页使用的 WebSocket |
| `src/sources.rs` | 各 Agent 的会话记录：轮次、回答、模型 |
| `src/queue.rs` | 等待 Agent 空闲的排队消息 |
| `src/usage.rs` | 套餐额度 |
| `src/agents.rs` | 已支持的 Agent |
| `web/chat.js` | 解析各 Agent 的屏幕，与会话记录合并，渲染对话 |
| `web/app.js`、`web/app.css`、`web/i18n.js`、`web/sw.js` | 网页、样式、多语言、Service Worker |
| `build.ts`、`build.rs` | 把网页打包进程序 |
| `vendor/`、`fonts/` | 网页用到的库和字体；可用 `fetch-vendor.sh` 重新获取 |

有哪些轮次以会话记录为准，正在进行的内容以屏幕为准；两者由 `web/chat.js` 中的 `compose` 合并。

## 开发

```bash
./build.sh                               # 网页和程序
./build.sh --page                        # 只构建网页，输出到 dist/
cargo test --release                     # 单元测试，需要先构建一次
node tests/parse.mjs                     # 只测试屏幕解析：不需要浏览器和服务器
node tests/queue.mjs                     # 在独立的 hc 会话中用模拟 Agent 测试消息排队
bunx playwright-core install chromium    # 只需一次，供下面两个测试使用
node tests/check.mjs [文件夹]            # 只查看；指定一个已有的文件夹时，会在其中保存截图
node tests/full.mjs                      # 在模拟的慢速网络下输入并发送
```

网页打包在程序里，所以改动要在构建并重启后才会生效。想在不影响现有服务的情况下试用，可以运行 `SAMARITAN_PORT=8624 ./samaritan`，并在测试命令前加上 `P=8624`。

`check.mjs` 会打开每个运行中的终端，但不输入任何内容。它的截图包含你的对话，请不要公开。`full.mjs` 会启动一个 shell 和一个 Claude Code，都命名为 `throwaway-test`，结束时自动删除。它需要一个 Claude Code 已信任的文件夹：默认是仓库的上一级目录，也可以用 `CWD=<文件夹>` 指定。

**添加新的 Agent**：在 `AGENTS`（`src/agents.rs`）中加一行，在 `DIALECTS`（`web/chat.js`）中加入它的屏幕解析方式，在 `web/marks.js` 中加入 logo；如果要读取它的额度，再在 `AGENT_PROVIDER`（`web/app.js`）中加一项。

## 故障排查

先运行 `curl -s 127.0.0.1:8623/api/health` 和 `journalctl --user -u samaritan -n 50`。

`curl -s '127.0.0.1:8623/api/terminal/<t>/read?lines=400'` 返回对话的原始数据：`text`（屏幕）、`messages`（记录中的回答）和 `prompts`（记录中的轮次）。如果这里就不对，查 `src/`；如果这里正确而网页显示不对，查 `web/`。

| 现象 | 可能的原因 |
| --- | --- |
| 显示“herdr-core 不可用” | core 没有运行：试试 `herdr-core ls` |
| 所有请求都返回 403 | 浏览器中的端口与 `SAMARITAN_PORT` 不一致 |
| 无法启动某个 Agent | 它所在的目录不在服务的 `PATH` 中 |
| 缺少较早的历史 | 没有找到该 Agent 的会话记录：见 `src/sources.rs` 中的 `Reader` |
| 轮次重复或切分错误 | Agent 更新后改变了屏幕或记录格式：见 `web/chat.js` 中对应的解析函数和 `src/sources.rs` 中的 `from_line` |
| 额度提示登录已过期 | 打开一次该 Agent，让它自己续期 |
| 某个套餐的额度一直读取失败 | 接口已变化：见 `src/usage.rs` 中对应的函数 |
| 改动没有生效 | 重新构建、重启服务，再刷新网页 |

最容易让对话显示出错的，是 Agent 自身的更新。

**已知限制**：较早的工具调用只显示一行，不含输出；没有会话记录的 Agent 只能显示终端里还保留的内容；终端视图只能回看终端自身保留的部分。

## 许可证

[MIT](LICENSE)。第三方组件沿用各自的许可证，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 致谢

界面风格和额度读取方式参考了 [Ovis](https://github.com/devswha/ovis)。

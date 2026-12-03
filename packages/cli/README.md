# mote-cli

[English](#english) · [中文](#中文)

Command-line client for mote, a self-hosted, flomo-style memo app that runs on Cloudflare Workers.

mote 的命令行客户端。mote 是一个跑在 Cloudflare Workers 上、可自部署的 flomo 风格笔记应用。

---

## English

> You need your own mote deployment. This CLI has no built-in server address. See the [repository README](https://github.com/ifooling/mote#deploy-to-cloudflare) to deploy one.

### Install

```sh
npm install -g mote-cli
```

Requires Node.js 20 or later. Once installed, the command is `mote`.

### Quick start

```sh
mote login --host https://mote.example.com   # confirm in the browser; asks for the address if --host is omitted
mote add "Weekly reports could be generated from memos #idea"
echo "Notes from a pipe #inbox" | mote add
mote search "weekly report"
```

### Commands

| Command | Description |
| --- | --- |
| `mote login [--host <url>]` | Sign in through the browser (device code). The address is saved after the first login. |
| `mote add [text]` | Create a memo. Reads stdin when no text is given. `#tags` (including `#a/b`) are recognized. |
| `mote search [query] [-t <tag>] [-n <limit>] [--json]` | Search memos (hybrid keyword + semantic). Default limit is 20. |
| `mote pin <id>` / `mote unpin <id>` | Pin / unpin a memo above the timeline. |
| `mote tags` | List tags with counts. |
| `mote export [-t <tag>] [-f md\|json] [-o <file>]` | Export memos as Markdown (default) or JSON, to stdout or a file. |
| `mote whoami` | Show the signed-in account and server. |
| `mote logout` | Delete the locally saved token. |

### Configuration

- The server address and token are stored in `~/.config/mote/config.json` (file mode `600`). `XDG_CONFIG_HOME` is respected.
- `MOTE_HOST` and `MOTE_TOKEN` override the config file, which is useful for scripts and CI. Create a token in **Settings › API Token** of your mote instance.
- `mote logout` only deletes the local copy. To revoke a token, use **Settings › API Token**.
- Memos created by the CLI are marked with a CLI source icon. To tag them automatically, turn on **Settings › API Token › Auto tags › CLI**.

Messages printed by the CLI are currently in Chinese.

---

## 中文

> 需要先有自己部署的 mote 服务，CLI 不内置任何服务地址。部署方法见[仓库 README](https://github.com/ifooling/mote/blob/main/README.zh-CN.md#部署到-cloudflare)。

### 安装

```sh
npm install -g mote-cli
```

需要 Node.js 20 或更高版本。安装后使用的命令是 `mote`。

### 快速开始

```sh
mote login --host https://mote.example.com   # 在浏览器里确认；不带 --host 时会询问地址
mote add "周报可以直接从 memo 里生成 #想法"
echo "从管道写入 #inbox" | mote add
mote search 周报
```

### 命令

| 命令 | 说明 |
| --- | --- |
| `mote login [--host <url>]` | 在浏览器里授权登录（设备码）。地址在第一次登录后保存。 |
| `mote add [内容]` | 新增 memo；不带内容时读取标准输入。支持 `#标签` 和层级 `#a/b`。 |
| `mote search [关键词] [-t <标签>] [-n <条数>] [--json]` | 搜索 memo（关键词 + 语义混合检索），默认 20 条。 |
| `mote pin <id>` / `mote unpin <id>` | 置顶 / 取消置顶一条 memo。 |
| `mote tags` | 列出标签和数量。 |
| `mote export [-t <标签>] [-f md\|json] [-o <文件>]` | 导出为 Markdown（默认）或 JSON，输出到终端或文件。 |
| `mote whoami` | 查看当前登录的账号和服务地址。 |
| `mote logout` | 删除本地保存的 Token。 |

### 配置

- 服务地址和 Token 保存在 `~/.config/mote/config.json`（权限 `600`），支持 `XDG_CONFIG_HOME`。
- 环境变量 `MOTE_HOST`、`MOTE_TOKEN` 优先于配置文件，适合脚本和 CI。Token 在 mote 的「设置 › API Token」里创建。
- `mote logout` 只删除本地副本。要让 Token 失效，请在「设置 › API Token」里撤销。
- CLI 写入的 memo 会显示 CLI 来源图标。想自动加标签，在「设置 › API Token › 自动标签 › CLI」里开启。

## License

`mote-cli` is licensed under the [MIT License](https://github.com/ifooling/mote/blob/main/packages/cli/LICENSE). The mote server it talks to is licensed separately under [AGPL-3.0](https://github.com/ifooling/mote/blob/main/LICENSE).

`mote-cli` 以 [MIT](https://github.com/ifooling/mote/blob/main/packages/cli/LICENSE) 授权；它所连接的 mote 服务端另以 [AGPL-3.0](https://github.com/ifooling/mote/blob/main/LICENSE) 授权。

# App.ChatMirror

ChatMirror archives conversations from multiple personal WhatsApp and Telegram accounts on your machine. Each chat gets one Markdown file per UTC day and a folder for attachments. Search conversations, send messages and reply with files from the terminal.

## Quick start

Use Linux x64 with Git, Node.js 26.x (26.13 or later) and npm.

```sh
git clone https://github.com/sergiocabral/App.ChatMirror.git
cd App.ChatMirror
npm install
npm start
```

Answer `y` to connect an account. Choose an alias such as `personal-wa` and a destination.

- **WhatsApp** — Scan the QR code or enter your phone number to get a pairing code. [Baileys](https://github.com/WhiskeySockets/Baileys) is unofficial. WhatsApp may restrict your account.
- **Telegram** — Get your [API ID and hash](https://my.telegram.org/apps) and sign in at the terminal. Review the [API terms](https://core.telegram.org/api/terms) and [restrictions on AI use](https://telegram.org/tos/content-licensing) before connecting agents.

By default, ChatMirror imports up to **30 days** of available history, then saves new messages as they arrive. Nothing expires automatically.

Keep both `~/ChatMirror/` (plain-text archives) and `~/.chatmirror/` (credentials and database) private.

## Everyday use

Run `npm start` to reconnect saved accounts. Press `A` to add an account, `M` for messages, `S` for sync, `L` to preview cleanup or `Q` to quit. To run without the menu, quit first and use `npm start -- --headless`.

While ChatMirror runs, open another terminal in the project directory. Replace `personal-wa` with your account alias.

```sh
./bin/chatmirror accounts list
./bin/chatmirror chats list --account personal-wa --limit 10
./bin/chatmirror messages search --account personal-wa --text invoice
./bin/chatmirror cleanup preview --account personal-wa --older-than 30d --part media
./bin/chatmirror --help
```

[Storage and cleanup](./docs/operations.md) · [CLI, SSH and MCP](./docs/remote.md) · [Implementation notes](./docs/progress.md) · [MIT License](./LICENSE)

# App.ChatMirror

Mirror multiple personal WhatsApp and Telegram accounts and [email inboxes](./docs/operations.md#email-inboxes) to local Markdown files and attachments. Browse and search everything, and send, reply and react on WhatsApp and Telegram, from the terminal, an authorized SSH client or the [optional web interface](./docs/web.md).

## Quick start

Use Linux x64 with Git, Node.js 26.x (26.13 or later) and npm. ChatMirror does not run on Windows itself, only in Ubuntu inside it: run `wsl --install -d Ubuntu` in PowerShell, open Ubuntu and do everything below there, with a new clone. It also opens on a Mac, but each version is tested on Linux only.

```sh
git clone https://github.com/sergiocabral/App.ChatMirror.git
cd App.ChatMirror
npm install
npm start
```

The opening shows the real path of your messages and of your logins, also as Windows writes it when you use WSL. Answer `y` to add an account. Choose an alias such as `personal-wa` and a mirror folder. Repeat for more accounts. Answering `n` with no accounts saves the initial configuration and exits.

- **WhatsApp** — Scan the QR code or enter your phone number to get a pairing code. [Baileys](https://github.com/WhiskeySockets/Baileys) is unofficial. WhatsApp may restrict your account.
- **Telegram** — Get your [API ID and hash](https://my.telegram.org/apps) and sign in at the terminal or in the local web interface. Review the [API terms](https://core.telegram.org/api/terms) and [restrictions on AI use](https://telegram.org/tos/content-licensing) before connecting agents.
- **Email** — Enter the IMAP server, user and password of the mailbox. Some providers need an app password. Only the inbox is read and nothing is marked as read. When an email leaves the inbox, its copy here is [deleted after 30 days](./docs/operations.md#email-inboxes). These accounts never send.

The initial import requests **30 days** of available history by default, or the whole inbox for email. New messages accumulate until you clean up. Files are saved too, unless you [choose what each chat keeps](./docs/operations.md#what-to-keep), for example only the text of large groups and channels that you just follow. Keep both `~/ChatMirror/` (plain-text archives) and `~/.chatmirror/` (credentials and database) private.

[React with an emoji](./docs/operations.md#react) from the page, the terminal or a command. An archived message shows its [reactions and observed history](./docs/operations.md#reactions). The terminal shows current reactions. JSON clients also receive the history. Existing archives work in place.

## Start and manage accounts

Run one instance at a time. `npm start` reconnects saved accounts and opens the menu. For unattended use, quit the menu first, then run `npm start -- --headless`. Stop with Ctrl+C.

| Menu key      | Action                                                         |
| ------------- | -------------------------------------------------------------- |
| A / I / C / R | Add, connect, configure or remove an account                   |
| M / S         | Read, send, react, delete emails or manage sync                |
| D / L         | Check disk space or preview and confirm local cleanup          |
| W             | Show web status, enable or disable web access, change the port |
| P / Q         | Manage remote access profiles or quit                          |

Web access starts **off**. Choose **W → E** and confirm to open [http://127.0.0.1:8787](http://127.0.0.1:8787). ChatMirror remembers this setting in both terminal and headless mode. **Anyone who can reach the port has full owner access, without a login.** Use only a trusted machine and a [private SSH tunnel](./docs/web.md#connecting-over-ssh).

**Activity**, at the top of the page, shows who used ChatMirror, a person or an AI, and for what. It tells them apart by the way in and never has the text of a message. See [what it has and what it cannot tell](./docs/operations.md#activity).

Choose **M → alias → L** for recent conversations. Select a number to read, then **E** to react or **R** to reply. **/** finds a name or known phone, **C** shows contacts without messages and **I** shows exact IDs. **F** in the Messages menu searches message text. Use **Enter** on the main menu to refresh account status and **S → alias → H** to request older history.

### Upgrading to 1.10.0

Stop ChatMirror, back up both folders, update the checkout, run `npm ci` and start with the same paths. There is no new pairing. The [activity log](./docs/operations.md#activity) begins at the first start. Everything goes on being saved until you [choose otherwise](./docs/operations.md#what-to-keep). Versions before 1.7.0 ignore these choices, so going back to one of them saves everything new again. Coming from 1.4.0 or earlier, the first synchronization reads the whole period once more, which may take hours in a large account. Earlier versions left out who wrote each message in the imported history of WhatsApp groups. The first start asks for those groups again, and then for their files that had failed. The phone sends them over its own connection, so keep it online and on Wi-Fi. The database only gains tables that earlier versions ignore, so you can go back. Reload any open web page.

### Upgrading to 1.2.1

[Rename an alias](./docs/operations.md#account-aliases) without pairing again. During history import, **C → Rename alias** offers to stop and restart synchronization for that account. Press **Enter** on the main menu to check reconnection. Existing WhatsApp archives retain their layout until the owner [previews and confirms consolidation](./docs/operations.md#consolidate-whatsapp-direct-chats) offline. This combines verified phone and linked-ID folders. Refresh saved chat IDs after migration.

## Erase everything

```sh
npm run destroy
```

This erases the messages, the files, the logins, the database and the folder of this program from this computer. It shows what it will erase and asks once. Then it closes ChatMirror, signs out of WhatsApp and Telegram and erases everything. Without internet, it erases everything anyway and says what to do on your phone. Your own files in the folders of messages stay. See [what stays](./docs/operations.md#erase-everything).

## Commands

With the app running, open a second terminal in the project folder. Replace `personal-wa` with your alias.

```sh
./bin/chatmirror --help
./bin/chatmirror accounts list
./bin/chatmirror chats list --account personal-wa --limit 10
./bin/chatmirror chats browse --account personal-wa --query Garden
./bin/chatmirror messages search --account personal-wa --text invoice
./bin/chatmirror chats keep --account personal-tg --kind channel --keep text
./bin/chatmirror cleanup preview --account personal-wa --older-than 30d --part media
./bin/chatmirror messages delete --account personal-mail --older-than 90d
./bin/chatmirror activity list --who ai --limit 10
```

Use `./bin/chatmirror <area> <action>` with the flags shown by `--help`. Output is JSON.

| Area          | Actions                                                                         |
| ------------- | ------------------------------------------------------------------------------- |
| `accounts`    | `list`, `add`, `reconnect`, `configure`, `rename`, `remove`                     |
| `chats`       | `list`, `browse`, `usage`, `keep`, `map` (owner), `consolidate` (offline owner) |
| `messages`    | `list`, `search`, `send`, `reply`, `status`, `delete` (email)                   |
| `attachments` | `upload`, `download`, `retry`, `release`                                        |
| `sync`        | `pause`, `resume`, `history`                                                    |
| `web`         | `status`, `start [--port PORT]`, `stop` (local owner only)                      |
| `cleanup`     | `preview`, `confirm`                                                            |
| `activity`    | `list` (local owner only)                                                       |

`messages delete`, `attachments release` and `cleanup preview` only show what would be removed, with a confirmation for the actual removal. Complete sign-in in the interactive menu or local web interface. See [CLI, SSH and MCP](./docs/remote.md) for sending files, checking delivery requests, `rpc`, `mcp` and the restricted SSH `gateway`.

[Storage and cleanup](./docs/operations.md) · [Implementation notes](./docs/progress.md) · [MIT License](./LICENSE)

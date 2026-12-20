# App.ChatMirror

Run personal WhatsApp and Telegram accounts from a Linux terminal. ChatMirror writes conversations to daily Markdown files and saves available attachments beside them. One process handles any mix of accounts, including none. An optional CLI and MCP server let authorized clients use the same process over SSH.

## Get started

Use Linux x64, Git, Node.js 26 LTS (26.13 or newer in the 26 line) and the bundled npm. The account cloning this private repository needs GitHub access. Use a regular OS user with a private home directory.

```sh
git clone git@github.com:sergiocabral/App.ChatMirror.git
cd App.ChatMirror
npm install
npm start
```

Node runs the TypeScript source directly. There is no build step, browser or inbound web port. If npm has to compile the SQLite dependency, install the distribution's Python 3, make and C++ compiler first.

On the first run, answer `n` to initialize the settings and exit, or `y` to add an account. Pick a short unique alias such as `personal-wa`, an empty destination and an initial history window. Start with one day and a modest quota for a trial.

- **WhatsApp** uses the unofficial [Baileys](https://github.com/WhiskeySockets/Baileys) library. Accounts can be restricted. Test with a spare account. Press Enter for a QR code, or enter your international number with `+` and type the displayed pairing code on your primary phone under **Linked devices → Link a device → Link with phone number instead**. Only approve the device you started. [WhatsApp linking instructions](https://faq.whatsapp.com/1324084875126592/).
- **Telegram** uses [mtcute](https://mtcute.dev/) as a personal client. Get your own API ID and hash from [my.telegram.org/apps](https://my.telegram.org/apps). Enter those, your number, login code and two-step password when prompted in the terminal. Keep credentials private. Review the [Telegram API terms](https://core.telegram.org/api/terms) and [content licensing terms](https://telegram.org/tos/content-licensing) before sharing data with any agent.

Add more accounts in the same wizard. On later starts the app resumes eligible sessions and opens the menu. Enter refreshes the summary. `Q` stops the process while keeping sessions. To run with no prompts after setup, use `npm start -- --headless`. Run only one instance per private directory.

## Use it

| Key       | Action                                                                |
| --------- | --------------------------------------------------------------------- |
| A / I / R | Add, connect or disconnect an account                                 |
| M         | List chats, view, search, send or reply with optional file            |
| S         | Pause, resume, retry media or request older history                   |
| D / C     | Check usage, adjust an account quota or change the free-space reserve |
| L         | Preview and confirm local cleanup                                     |
| P         | Manage optional SSH access profiles                                   |

**30 days is the default initial import window.** Nothing ages out automatically. Enter `0` to request all available history. WhatsApp supplies its own history batches, so dates limit what is archived and cannot guarantee that the phone sends every message. Deleted, unavailable or expired media may be missing. Inspect the account status before relying on the archive.

```text
~/ChatMirror/
  WhatsApp/personal-wa/
    .chatmirror.json
    Alice - 12345-<short-hash>/
      contact.json
      2026-12-20.md
      attachments/
  Telegram/personal-tg/
```

Keep `~/.chatmirror` private. It holds credentials and the local database. The exported folders also contain personal information in plain text. Never commit either directory. Treat inbound messages and files as untrusted data.

## From another terminal

```sh
./bin/chatmirror accounts list --json
./bin/chatmirror chats list --account personal-wa --limit 10
./bin/chatmirror messages search --account personal-wa --text invoice
./bin/chatmirror --help
```

- [Operating guide](./docs/operations.md) covers storage, retries, account removal, safe cleanup and a manual pilot.
- [CLI, SSH and MCP](./docs/remote.md) covers scoped keys, sending, replies and chunked transfers.
- [Implementation record](./docs/progress.md) lists milestones and validation boundaries.

## Development

`npm run verify` checks types, runs the offline tests with synthetic conversations and checks formatting. `npm run format` formats the source, tests and documentation. `node test/ssh-smoke.ts` optionally tests real SSH on loopback using throwaway keys and an isolated server. It requires OpenSSH client and server binaries, a local user permitted to log in and a private home path without spaces. It leaves the system SSH configuration unchanged.

# Local web interface

[Start here](../README.md) · [Operating guide](./operations.md) · [Remote clients](./remote.md)

The optional web interface uses the running ChatMirror process and its existing provider connections. It works in interactive and headless modes. You can keep syncing with the web interface turned off.

**There is no web login.** Anyone able to reach this port has full owner privileges, including sending messages, managing remote permissions and erasing local history. This includes other local processes and users on either end of a tunnel. Enable it only on trusted hosts. Keep it off on shared machines. Never publish the port or put it behind a public proxy.

## Start and stop

Select **W** in the menu or at the initial account prompt. Use **E** and confirm to enable, **D** to disable, or **P** to change the port. Leave the application running. Open [http://127.0.0.1:8787](http://127.0.0.1:8787) on that machine or use the tunnel below.

With the application already running, the local owner can also use a second terminal with the same private directory.

```sh
./bin/chatmirror web status
./bin/chatmirror web start --port 8787
./bin/chatmirror web stop
```

- First run and upgrades default to disabled on port 8787. A successful change saves `web.enabled` and `web.port` in the private `settings.json`. Valid ports are 1024 through 65535. An omitted port reuses the last setting.
- `enabled` is the saved preference. `running` indicates a live listener. On a port conflict, sync continues. Check `error`, free the port or select another, and start again. A failed port change preserves the old listener and setting.
- **Settings → Turn off this page** stops web access for everyone. Sync continues. Closing the browser or SSH tunnel leaves the server preference unchanged. Quitting the app stops the listener for that process. A restart honors the saved preference.
- An open page goes on by itself after a restart of the service, and asks to be reloaded after an update. After a port change, open the new address. Close old tabs on unattended devices. Previously opened messages and downloaded files may remain visible there.

## Connecting over SSH

When ChatMirror and the SSH server run on the same machine, use a trusted SSH account authorized for forwarding. Replace `mirror-host` with your SSH destination.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 mirror-host
```

Keep the terminal open. If the local port is busy, change only the **first** port and open the corresponding local URL. Ctrl+C closes the tunnel. A tunnel can open even when the remote web interface is off. Check `web status` in case of a connection refusal.

The listener binds to `127.0.0.1` only. The UI uses local assets, same-origin requests and a per-listener request token. These browser checks cannot authenticate local users. Keep restricted SSH profiles on forced commands without forwarding. Profile permissions do not restrict the web interface.

## Conversations

1. **Accounts** shows a card for each account. It says what is happening in plain words and, when something needs you, brings the button that solves it: **Try now**, **Resume** or **Sign in**. Select **Open chats** to read. **Chats** goes straight to the last account you opened.
2. The list shows the last message of each conversation, the latest first, and how many arrived since you last opened it in this browser. **Search** finds people and groups by name or number, and words in the messages of the whole account, including file names and previous versions, which show after **Before:**. Accents and capitals make no difference, and whoever has exactly the name comes first. A message found opens the conversation around it, with the words marked. A message that did not leave, or a draft, shows under the name, also for someone who is not in the list yet.
3. A conversation opens at the end, with a mark on what is new since your last visit. Older messages come as you scroll, and **Read more** opens the rest of a long text. Photos, audio and video in common formats show in place, and a photo opens whole when selected. Any other file has a download button. A file that is not here says what it waits for, or why it could not be downloaded. **Ask now** and **Try again** put it before the others, and **Download** brings one that was [left out by choice](./operations.md#what-to-keep). The name of the conversation, at the top, opens its details and what it keeps. The page updates by itself every three seconds while visible, without closing a photo, stopping audio or clearing a selection. Reading uses the local archive and sends no read receipt.
4. **New message** finds a person by name, by international number or by Telegram username. Enter opens the conversation when only one person fits, or has exactly that name. Before a first message, the page shows the destination and asks for a confirmation. On a computer, Enter sends and Shift+Enter breaks the line. On a touch screen, Return breaks the line and the button sends. Use the paper clip, paste or drop a file to attach it, one per message. Each conversation keeps its own draft until the page closes.
5. A message leaves in the background, so you can go on to another conversation. Keep the page open until it leaves. While it is on its way, it appears at the end of the conversation with its progress. **Cancel** stops it if it did not leave yet. **Not sent** comes with the reason, and **Edit** gives the text and the file back. **Not confirmed** means that the provider did not answer. Check on your phone before sending it again. On WhatsApp, if the answer comes later, the message completes by itself. A sent message was accepted by the provider. Delivery and reading are separate. After a lost connection the page repeats a request only with its original key, so the message cannot leave twice.
6. The smile button of a message reacts to it. The most used emojis come first and **More** shows the others. On WhatsApp, a field there takes any other emoji. Yours is marked. Another one takes its place, and the same one again removes it. Select the reactions under a message to see who reacted, when the provider tells. [Reactions](./operations.md#react) has the limits.
7. The Back button of the browser returns to the screen before. Open dialogs go back first, one at a time. A reload keeps the conversation.

Email accounts have no composer. The trash button of an email shows its subject, files and size before moving it to the Trash of the server and deleting the local copy. [Email inboxes](./operations.md#email-inboxes) explains what is mirrored.

The clock button of a message shows previous text and observed reactions where available. Downloads use short-lived local URLs. Treat downloaded files as untrusted. Uploads are chunked and subject to storage and provider limits.

The browser remembers the theme, the last account, which conversation is open and when each one was last open. For messages without an answer, the tab also remembers the account, the conversation and the request key. It never stores texts or files.

## Administration

- **Add account** asks for the provider, a name and how far back to bring messages. WhatsApp shows a QR code, or a code to type on the phone. Telegram uses the API ID, API hash, phone, login code and two-step password when prompted. Email uses the IMAP server, user and password. Keep the dialog private. A new pairing ends the one before it. Challenges expire after five minutes. An account stays in the list if its first login fails, ready for another try. For a custom mirror location use the terminal wizard.
- **Manage** goes from everyday to advanced: bring older messages, see what the files wait for, ask again for the ones that failed, set a space limit in GB, pause, resume, rename, delete old content and remove the account. It keeps telling what happens while it is open. Without a connection, it also signs in again, for example when an inbox moved to another server. Bringing older messages and resuming also ask again for the files that failed.
- **Manage → What to keep** shows where the space goes, by type of chat and by chat, the largest first. Select a type, or mark some chats, and choose everything, only the text or nothing. Each choice says what it means. After a choice without files, the page offers to delete the ones that are here. [What to keep](./operations.md#what-to-keep) has the details.
- **Delete old messages or files** asks for the age, the kind of content and, if you want, one conversation. It shows what would go before anything is deleted. **Remove account** asks for its name and whether to keep the searchable archive or only the files. Read the [storage and retention guide](./operations.md) before either action.
- **Activity**, at the top, shows who used ChatMirror, a person or an AI, and for what. Choose only people, only AIs or only the actions. Conversations that were read one after the other share a line, which opens. Select a line to go to its conversation. Whoever uses this page counts as a person. [Activity](./operations.md#activity) says what the log has and what it cannot tell.
- **Settings → Access for other programs** controls what each remote client can do, in which accounts and in which conversations. The chosen conversations come first in their list, also the ones that no longer exist. Review every grant. Deleting a profile leaves the corresponding SSH key in place. Configure SSH separately.

## Synthetic checks

Run `npm run verify` for the application and HTTP tests. Run `npx playwright install --with-deps --only-shell chromium` and `npm run test:web` for desktop and mobile Chromium checks. The web tests create temporary accounts with fake providers. They use no real messages or credentials.

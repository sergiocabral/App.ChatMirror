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
- **Settings → Turn off web interface** stops web access for everyone. Sync continues. Closing the browser or SSH tunnel leaves the server preference unchanged. Quitting the app stops the listener for that process. A restart honors the saved preference.
- An open page goes on by itself after a restart of the service, and asks to be reloaded after an update. After a port change, open the new address. Close old tabs on unattended devices. Previously opened messages and downloaded files may remain visible there.

## Connecting over SSH

When ChatMirror and the SSH server run on the same machine, use a trusted SSH account authorized for forwarding. Replace `mirror-host` with your SSH destination.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 mirror-host
```

Keep the terminal open. If the local port is busy, change only the **first** port and open the corresponding local URL. Ctrl+C closes the tunnel. A tunnel can open even when the remote web interface is off. Check `web status` in case of a connection refusal.

The listener binds to `127.0.0.1` only. The UI uses local assets, same-origin requests and a per-listener request token. These browser checks cannot authenticate local users. Keep restricted SSH profiles on forced commands without forwarding. Profile permissions do not restrict the web interface.

## Conversations

1. In **Accounts**, check the alias, provider, connection, import progress, storage, warnings and transfer counts. Select **Open chats**. The selector changes the sending account. Each conversation keeps its own draft until the page closes.
2. **Recent** shows conversations by activity. **Contacts** includes contacts without messages. Search by name or known phone across both. **Messages** searches archived text and previous versions across the account, including messages not yet loaded.
3. Open a chat to see the latest 50 records in chronological order in the browser's time zone. Select **Load older messages** for the next page. Search results open around the matching message. Use **Jump to latest** to return. The active view refreshes about every four seconds while visible and outside dialogs. Reading uses the local archive and sends no read receipt.
4. Select the conversation header to see the full account and destination. Check both before sending. Use **Reply** or attach a file, then click **Send** or press Enter. Shift+Enter inserts a line break. Existing conversations send immediately. **New message** accepts an international number, with or without spaces, or a Telegram username. ChatMirror finds the person before you write. Review the destination before confirming a first message.
5. A message leaves in the background, so you can go on to another conversation. Keep the page open until it leaves. While it is on its way, it appears at the end of the conversation with its progress. **Cancel** stops it if it did not leave yet. **Not sent** comes with the reason, and **Edit** gives the text and the file back. **Not confirmed** means that the provider did not answer. Check on your phone before sending it again. On WhatsApp, if the answer comes later, the message completes by itself. A sent message was accepted by the provider. Delivery and reading are separate. After a lost connection the page repeats a request only with its original key, so the message cannot leave twice. For messages without an answer, the tab remembers the account, the conversation and the request key, never the text.

Email accounts have no composer. The trash button of an email shows its subject, files and size before moving it to the Trash of the server and deleting the local copy. [Email inboxes](./operations.md#email-inboxes) explains what is mirrored.

Message details show previous text and observed reactions where available. Media previews are limited to common image, audio and video formats. Downloads use short-lived local URLs. Treat downloaded files as untrusted. Uploads are chunked and subject to storage and provider limits.

## Administration

- Use **Add account** or **Manage → Connect account**. WhatsApp supports a QR code or phone pairing. Telegram uses the API ID, API hash, phone, login code and two-step password when prompted. Email uses the IMAP server, user and password. Keep the dialog private. A new pairing ends the one before it. Challenges expire after five minutes. An account stays in the list if its first login fails, ready for another try. For a custom mirror location use the terminal wizard.
- **Manage** lets you adjust quota, pause, resume, retry downloads, extend history and review alias changes. Extending history and resuming can retry failed transfers. Check the counts before continuing.
- Preview cleanup by age, content and optional chat ID before confirming local deletion. Account removal requires typing the alias and choosing whether to retain the searchable archive or only files. Read the [storage and retention guide](./operations.md) before either action.
- **Settings → Access profiles** controls account, conversation and operation scopes for remote clients. Review every grant. Revoking a profile leaves the corresponding SSH key in place. Configure SSH separately.

## Synthetic checks

Run `npm run verify` for the application and HTTP tests. Run `npx playwright install --with-deps --only-shell chromium` and `npm run test:web` for desktop and mobile Chromium checks. The web tests create temporary accounts with fake providers. They use no real messages or credentials.

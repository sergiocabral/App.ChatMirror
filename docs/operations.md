# Operating guide

[Start here](../README.md) · [Remote clients](./remote.md)

## Storage and privacy

`CHATMIRROR_HOME` selects the private directory. Set it consistently in the app and every local client, including SSH forced commands. It defaults to `~/.chatmirror`. Use a dedicated, local, owner-only directory. Startup sets directory permissions to 0700. Never set this variable to your home directory or an existing shared folder.

| Location           | Contents                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `settings.json`    | Absolute default mirror parent, global `reserveBytes` and optional [web preferences](./web.md)                   |
| `database.sqlite`  | Accounts, local message index, queued media, cleanup boundaries, send receipts and the [activity log](#activity) |
| `sessions/<alias>` | Provider credentials, keys, email logins and Telegram app configuration                                          |
| `profiles/*.json`  | Permissions for restricted clients                                                                               |
| `control.sock`     | Live owner-only Unix socket                                                                                      |
| `uploads/`         | Short-lived files staged for sending                                                                             |

Each account uses a separate mirror directory. The default is `~/ChatMirror/<WhatsApp, Telegram or Email>/<alias>`. A new destination must be empty, outside the clone, other accounts and private storage. Use real paths without symlinks. Keep the mirror writable only by the app owner. If a reader needs direct filesystem access, expose only the intended exported files read-only. Direct readers bypass application permissions and leave no line in the [activity log](#activity).

The mirror includes a manifest tying it to the original provider identity. Conversation folders get a stable suffix from the chat ID and keep their original names. `contact.json` carries chat metadata. Each UTC day has an ordered Markdown page. Indented text is message content. Hidden comments carry boundaries and metadata used for reindexing. Leave these files unchanged. Write notes elsewhere. Where a sender or a reaction only carries an address, the page shows the name that the account knows for it and the comment keeps the address. The app records observed edits and source deletions, retaining previously observed versions until local cleanup.

The local database, media and sessions are sensitive. Use an encrypted disk and appropriate backups. Stop the process cleanly before copying private state and mirror folders together. Keep only one live instance of each session. No service or login key is installed automatically.

## Reading the terminal

Each account has its own status block. **Enter** refreshes the snapshot without reconnecting. Connection, active history import, saved messages and attachment downloads are separate. The attachments line also counts the files that wait for the phone or for space, the ones that are no longer available and the ones [left out by choice](#what-to-keep). A history warning leaves by itself after an import that ends without problems.

Use **S → account → H** to check the current UTC boundary and extend it. Enter **0** for all available history. Wait for connection and any running import before retrying. The new boundary persists across restarts.

Telegram may request a one-time login code and then the password previously set for two-step verification. Enter both only at the corresponding hidden prompts.

**Q** closes this process, retaining logins and local files. For standalone unattended sync, start `npm start -- --headless` after quitting. A service wrapper may restore a background process on exit. **R** explicitly removes a login.

## History, disk and recovery

- The initial date is computed once per account. For example, 30 days means the preceding 30 × 24 hours when registered. An explicit history extension moves the boundary further back. It never shortens the archive. Zero requests everything available and is the default for email.
- Telegram iterates cloud dialogs and recent messages, including archived dialogs. When Telegram asks to wait, the import waits and goes on from the same place. Each conversation remembers how far it was read, so a later pass only repeats its last day. Secret chats are outside this client. Protected and temporary messages identified by the provider are skipped.
- WhatsApp sends each message only once to a linked device. ChatMirror writes it to disk as it arrives, in a queue inside the private database, and it leaves the queue when it reaches the archive. Neither a pause nor a lost connection loses it. A power cut can only lose what was arriving in that very instant.
- WhatsApp delivers [linked-device history](https://baileys.wiki/advanced/history-sync) and may allow requests for older batches from known messages. Keep the phone online for initial sync. Each conversation is asked only for the part it still misses. Versions before 1.6.0 left out who wrote each message in the history of groups. The first start after the upgrade asks for those groups once more and fills it in. If a part of the history is no longer at WhatsApp, `issue` says so until a new login asks for it again. Requested days cannot force WhatsApp to supply missing chats or limit its initial network payload. View-once and disappearing content identified by the adapter is skipped, also from the queue.
- Unsupported message types can appear as labels. `last` records the last finished history pass. Always check `issue` too. Neither a completed pass nor an empty queue proves full coverage.
- Attachments are queued individually and written through temporary files. `pending` and `failed` count them. One that fails is tried again by itself after 1, 5 and 30 minutes, then less often, for about four days, after the ones that failed less. While the phone does not answer, it goes on once a day for two more weeks. Only then it counts as failed, with the reason, and waits for **S → R**, or for `chatmirror attachments retry` with a `--limit` to ask for a few. With `--chat` and `--message` it asks for one file, before all the others. One file that waits, or does not fit in the quota, does not hold the others.
- WhatsApp keeps files for some weeks. After that only the phone may still have them, and ChatMirror asks it for one every ten seconds. The phone sends each one over its own connection, so prefer Wi-Fi. Keep it online, with WhatsApp open now and then. Thousands of old files take many hours, and new messages do not wait for them. A late answer still counts. When the phone answers that it no longer has a file, nobody has it anymore. It leaves the queue and counts as `gone`. Many phones encrypt the file again before they send it, with a key that they do not tell their linked devices. Only the phone can open such a file, so it counts as `gone` too. After ten of them in a row ChatMirror leaves the phone alone, and the other old files count as `gone` without asking. To find out later whether its copies open, for example after you change the phone, ask again for the files of a chat with `chatmirror attachments retry` and `--chat`. A file that the phone refuses for another reason counts as failed at once.
- The default free-space reserve is 1 GiB. Quota is per account, in MiB in the menu and bytes in the CLI. Zero quota disables that limit. Usage counts generated pages and downloaded media. Leave room for the private index, sessions, metadata, temporary files and filesystem overhead. These safeguards are best effort.
- Files stop 256 MiB before either limit, or at nine tenths of a small quota, and messages go on without them. A file above 20 MiB also waits while the smaller ones still need the space. Whatever waits for space is tried again every hour, when the quota changes, after a cleanup and as soon as other files are deleted here. Only when the messages no longer fit does the account pause. Use **D** to inspect, free space or adjust **C**, then **S → R**. **S → P** pauses without logging out. Failed attachments can be retried if the provider still offers them.
- Without its mirror folder, for example when a disk is not mounted, an account stops with the status `folder missing` and starts no other archive in its place. What it already received stays in the database. The account goes on by itself when the folder returns. If the folder is gone for good, remove the login with **R** and `offline`, then connect again with **I**. The text comes back from the database, and **S → R** asks for the files again. WhatsApp files that had already been saved only come back from a backup of the folder. To give up the account instead, remove it a second time with `files`, which erases what the database still holds.
- A lost connection is retried by itself and never touches the saved login. Only a login that the provider refuses waits for a person, as `login required`. Use **I** in the interactive menu or **Sign in** on the card of the account in the local web interface. A saved login that still works is used again. The menu asks for a new one only if it is refused, and the page asks before trying. The details of an email account typed on the page replace the saved ones only if they work. To switch from headless to the interactive menu, stop the process first and reopen `npm start` with the same private directory. Check your linked devices in the provider if authorization failed.

## What to keep

Every chat keeps its text and its files until you choose otherwise. A choice for one type of chat also covers the chats that begin later. A chat may have a choice of its own, which prevails. Use **C → account → K** in the menu, **Manage → What to keep** or the name of a conversation on the page, or the commands below.

| Choice       | What is saved from now on                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| `everything` | Text and files.                                                                                            |
| `text`       | Text, with the name and size of each file. A file comes only when you ask for it.                          |
| `nothing`    | No new messages. Edits, deletions and reactions still reach the ones that are here, while ChatMirror runs. |
| `default`    | A chat follows its type again. A type goes back to `everything`.                                           |

```sh
chatmirror chats usage --account personal-tg
chatmirror chats keep --account personal-tg --kind channel --keep text
chatmirror chats keep --account personal-tg --chat 12345 --keep everything
chatmirror attachments release --account personal-tg --kind channel
chatmirror attachments retry --account personal-tg --chat 12345 --message 42
```

- The types are `direct`, `group`, `supergroup` and `channel`. Telegram turns a group into a supergroup when it grows or becomes public. For ChatMirror the supergroup is a new chat, which follows the choice for its type. WhatsApp has no supergroups. An inbox is always copied whole.
- A person on WhatsApp may have two conversations here, one for the phone address and one for the linked ID, until somebody [joins them](#consolidate-whatsapp-direct-chats). A choice is for both when WhatsApp has told that they belong together. If it tells later, only a choice that keeps more reaches the other one, because a number may have a new owner.
- `chats usage` shows the space of each type and of each chat, the largest first, with how many messages are yours. `missing` counts the files that are not here but may still come.
- With `text`, files leave the queue and count as `skipped`, except the ones that you asked for one by one. After `everything` they enter it again, but WhatsApp only keeps files for some weeks.
- With `nothing`, the first call only answers with a warning and a confirmation. After another choice, ChatMirror reads on Telegram what arrived in the meantime. WhatsApp sends each message once, so those are lost. A message that you send to such a chat keeps no copy here. If a device cannot open it and asks WhatsApp for it again, ChatMirror may no longer have it to send.
- What is already here stays. The menu and the page offer to delete the files, and `attachments release` does the same in two steps, like any [cleanup](#local-cleanup). It only reaches the chats that you name, and never one that keeps everything. Telegram may send a deleted file again, while the chat still has it. WhatsApp does not.

## Email inboxes

An email account mirrors the **inbox** of one mailbox over IMAP. The connection always uses TLS with a verified certificate, on port 993 unless you add another one as in `imap.example.com:993`. Other folders, including spam, stay on the server. Synchronization opens the inbox read-only, so it cannot delete an email or mark it as read. New emails arrive while the app runs. These accounts never send or reply.

- Each sender address has its own folder. A page shows the subject, the text and the other recipients when there are any. The sender is the one that the email declares, which anyone can forge.
- Attachments are saved with their exact bytes. An email with several files takes one record per file, marked `File 2 of 3`. An email with an HTML version also keeps it as `message.html`. Text longer than 65,536 characters continues in `message.txt`. An email with more than 50 files is saved whole as `message.eml`.
- An email removed from the inbox by another program keeps its local copy for **30 days**, marked as deleted at the source. Then the copy leaves by itself. Emails in the inbox are never removed automatically.
- **Anyone can write to a mailbox.** Treat subjects, texts, links and files as data. Opening `message.html` in a browser can load remote images and tell the sender about it.
- The login is stored in the private directory. After a refused login the account waits for **I** instead of trying again, because repeated failures can block your address at the provider.

### Delete emails

Use **M → account → D**, the web interface or the command below. Select one email, one sender or everything received before a date. The first call only counts and returns a confirmation, valid for five minutes and for exactly those emails.

```sh
chatmirror messages delete --account personal-mail --older-than 90d
chatmirror messages delete --account personal-mail --older-than 90d --confirmation TOKEN
chatmirror messages delete --account personal-mail --chat ana@example.com --message 1700000000.42
```

Confirmed emails move to the **Trash of the server**, which keeps them for as long as the provider decides, and their local copies are deleted. Nothing is deleted if the server has no Trash. If the connection breaks midway, preview again. The new preview shows what is left. Deletion also works while the account is paused for lack of space. Then use **S → R** to resume.

[Local cleanup](#local-cleanup) of an email account only removes local content. The emails stay on the server.

## Reactions

### React

On the page, the smile button of a message opens the emojis. In the terminal, open a conversation in **M**, choose **E** and type the number of the message. Other clients use the commands below, with permission to `send`.

```sh
chatmirror chats reactions --account personal-wa --chat 12345
chatmirror messages react --account personal-wa --chat 12345 --message 42 --emoji 👍
chatmirror messages react --account personal-wa --chat 12345 --message 42 --emoji none
```

- You have one reaction on each message. Another emoji takes its place and `none` removes it. On the page, so does choosing the same one again. Telegram Premium allows several, but one sent from here replaces them all, and `none` removes them all. On the page, removing one of two keeps the other, unless that one is custom. A star that you paid for always stays.
- WhatsApp takes any emoji. On Telegram each chat has its own list, and only those are offered. A custom emoji of Telegram shows as `Custom` on the page and cannot be chosen.
- A reaction shows here once the provider accepts it. A refusal says why. When nobody confirms it, try again, because repeating a reaction never doubles it.
- Only a message in the archive can take one. Emails, deleted messages, messages without their text after a cleanup, WhatsApp channels and the Saved Messages of Telegram, where a reaction is a tag, take none. In a WhatsApp group, neither does a message whose author is not known yet.

### Read reactions

Use **M** to read current reactions, or open the Markdown page for the **original message's UTC date**. Expand **Reaction history** there to inspect changes. A reaction arriving tomorrow updates today's message in place. It preserves the original text, order, edit history, media and message count. An emoji sent as a normal message remains a message.

In this example, Rae changed a reaction and removed it the next day.

**Reactions** · None active

<details>
<summary>Reaction history</summary>

- 2026-01-04T09:05:00.000Z · Rae reacted 👍
- 2026-01-04T09:07:00.000Z · Rae changed 👍 to ❤️
- 2026-01-05T13:20:00.000Z · Rae removed ❤️

</details>

- **WhatsApp** records individual changes in direct chats and groups. It uses the sender's timestamp when available. An event received late can fill an earlier gap. Broadcasts and channel reaction totals are outside this feature.
- A direct chat can have a phone address and a linked ID (LID). If a WhatsApp reaction uses a different address from its message, the app checks that both addresses point to each other in this account's local provider data. The original message stays in its original folder with the same read permissions. This lookup does not combine chat histories. If neither address matches, the event can only wait for its message while ChatMirror runs.
- **Telegram** records successive snapshots. A total can include people absent from the visible list. A person disappearing from that list does not prove they removed a reaction. Some chats show only totals. Partial snapshots are labeled. After a pause, the import reads the last day of each chat again, so a reaction that changed meanwhile on an older message stays here as it was. Custom emoji use `custom:<document ID>` and paid stars use `paid:⭐`. Saved-message tags are excluded.
- **Observed** marks the local observation time. Provider timestamps appear separately when available. Names can be missing or change. IDs and names in reactions are as private as the messages themselves.
- Only reactions supplied by the provider can be shown. An old import may contain just the current state. Events received before their message wait in memory while ChatMirror runs, up to 2,048 pending updates per account. Missing or excluded messages never create standalone reaction entries.
- To upgrade from 1.0.0, stop the app, back up private storage and mirror folders together, update the checkout, run `npm ci` and start with the same paths. No database migration, archive rebuild or fresh pairing is required by this change. Reactions discarded by an earlier version can appear only if delivered again.

## Activity

ChatMirror keeps a log of who used it, a person or an AI, and for what. The owner opens it with **Activity**, at the top of the [page](./web.md), or with a command. No access profile can read it.

```sh
chatmirror activity list
chatmirror activity list --who ai --only actions --limit 10
```

The way in tells them apart. A command, an SSH key and an MCP client cannot pass for a person, whatever they say about themselves.

| Way in                                                  | Shows as                                     |
| ------------------------------------------------------- | -------------------------------------------- |
| The page, and the menu in a terminal                    | **Person**                                   |
| A command on the same machine                           | **AI**, `command`                            |
| An SSH key [of its own](./remote.md#restricted-ssh-key) | **AI**, `SSH` and the name of the profile    |
| [MCP](./remote.md#mcp-over-stdio)                       | **AI**, `MCP` and the name the program gives |

- **Each action has its line**: what was sent, deleted or reacted to, what a chat keeps, and the changes to accounts, access profiles and the page. One that did not work comes with the reason. After _Tried to_, it may have been done, at least in part: the provider did not confirm a message, or a deletion stopped halfway. The line of a message changes if the answer comes later. After _Started to_, either it is still in progress or ChatMirror stopped in the middle.
- **Readings take one line per hour** for each conversation: one for reading it, one for searching and one for downloading files. Programs also have one for listing conversations. The line of a program counts the times. A conversation that stays open on the page is one reading, also while new messages arrive. If ChatMirror restarts meanwhile, they count as another one.
- **It never has** the text of a message, what somebody searched, the name of a file, a password or a code. Previews, questions about the state and the updates that an open page asks for by itself leave no line.
- A line leaves by itself after a year. Before that, only [erasing everything](#erase-everything) removes it. The lines of an account stay when the account is removed, and follow it when it gets another name.

It cannot tell everything:

- It does not know who the person was, because the page has no login. Programs that use commands on the same machine look alike too. Give each one an SSH key or MCP to tell them apart.
- A script, or a person who types a command, counts as an AI. Whatever uses the page or the menu in a terminal counts as a person, also an AI that controls a browser or a terminal.
- For a person, the list of conversations leaves no line, although the page shows the last message of each one.
- Whoever opens the files of the mirror directly leaves no line. To see everything that a program reads, let it read only through ChatMirror.
- It knows nothing of what happens on the phone or happened before 1.10.0.
- Whoever can write to the private directory can also change the log.

## Local cleanup

Choose **L**, an account or `*`, optionally one conversation, then the cutoff and which content to remove. Review the exact UTC boundary, affected messages, attachments and estimated bytes. Type the alias for each account to confirm. Leave it blank to skip.

| Option  | Effect on records strictly before the cutoff                                               |
| ------- | ------------------------------------------------------------------------------------------ |
| `text`  | Remove text, captions, older text versions and all reaction data. Keep media if present.   |
| `media` | Remove local attachments and pending downloads. Retain text and reactions where available. |
| `all`   | Remove each selected message including its reactions and attachments.                      |

Use `30d`, `90d`, `1y`, another positive number of days, or `YYYY-MM-DD` for midnight UTC. The preview lasts five minutes and expires if the selection changes. Cleanup is local and irreversible. Its boundary prevents later sync from restoring the removed parts, including previously unseen messages older than the boundary. It does not schedule future cleanup or delete anything at the provider. To remove emails from both sides, [delete them](#delete-emails) instead. File recovery from disk, SQLite free pages and older backups is outside this feature.

## Disconnect an account

Use **R**, choose the retention mode, then repeat the alias. The app attempts provider logout and removes the local login. Check linked devices manually if logout could not be verified.

- `offline` keeps the index searchable, including downloaded attachments.
- `files` keeps exported files and the account binding, drops the searchable conversation index and send receipts, and stops managing the files. Reconnect the same identity under the original alias using **I** to rebuild the index. Old download keys may no longer be available.

## Erase everything

`npm run destroy`, in the folder of the program, is a panic button. It is a separate command. The menu, the web interface, SSH profiles and MCP do not have it.

1. It lists the accounts and folders that it will erase. If the folder of the program has files or commits that exist nowhere else, it says so, because they go too.
2. It asks once. Type `DESTROY`. Anything else cancels.
3. It closes ChatMirror if it is open. If a service starts it again, nothing is erased. Stop and disable that service first. If it is frozen and does not close, nothing is erased either. Close its window or restart the computer.
4. It signs out of WhatsApp and Telegram, for at most 15 seconds. Ctrl+C skips this wait. From here on, closing the window does not stop it either.
5. It erases everything and lists what is left for you, such as a session to end on your phone.

The folder of the program goes whole. Everywhere else, only what ChatMirror wrote goes, by name. Your own files, folders and links there stay, and the command lists them. It also lists what may still exist somewhere: what it could not erase, a folder on a disk that is not connected, a file of ChatMirror that you moved and left a link to, and a folder that may belong to another ChatMirror, such as one of another computer that uses the same place.

If it is interrupted, run it again. It continues from there. If the folder of the program is already incomplete, clone it again first.

With `CHATMIRROR_HOME`, only that installation and its accounts are erased, together with the program. Without it, messages in `~/ChatMirror` that have no login in `~/.chatmirror` go too, and the list says so before you confirm. If they belong to a second installation, cancel and set its `CHATMIRROR_HOME`.

If the database or the whole private folder is missing or damaged, the command still finds the usual folders and the logins that are left. It cannot tell which other folders you chose for single accounts, and says so.

It ends with code 0 if nothing of ChatMirror is left or you cancelled, 1 if something may be left and 2 if it refused before erasing anything.

Some things are out of its reach:

- Conversations on your phone, emails on the server and copies that you made elsewhere.
- What your browser remembers about the web interface, including when you last opened each conversation. Clear the data of its address.
- The history of your terminal and the cache and logs of npm, which show that the program was here.
- Keys of other computers in `~/.ssh/authorized_keys` and a password that you made for ChatMirror in your email account.
- Data recovery. Erasing a file does not overwrite the disk. Only an encrypted disk protects against that.

## Pilot with test accounts

1. Link one spare account per provider with a one-day window and 256 MiB per account. Verify the names and statuses using **D**. Confirm both accounts reconnect after a clean exit and restart.
2. Use a conversation you control. Send a unique text and a harmless small file from the phone. Verify the daily page and compare the saved file. Photos sent as photos can be recompressed by the provider.
3. With the recipient's consent, use **M** to reply, then send a small document. Confirm receipt from the phone and one local entry per message. Keep the operation key if delivery is uncertain.
4. From the other test account, react to the original message. Verify a single summary and history entry. Change the emoji, then remove it, checking the page between steps. Compare with `messages list`. On Telegram, expect only the snapshots delivered.
5. Pause one account, check that the other still updates, then resume. Check for missing media or history warnings.
6. Preview cleanup without confirming it on any real account. Test irreversible operations only on disposable data. Revoke any test profiles and linked devices you no longer need.

## Account aliases

Each alias is unique across all providers, ignoring case. Use 1–48 ASCII letters, digits, hyphens or underscores, starting with a letter or digit. For example, use `demo-wa` and `demo-tg`. **Add** checks before asking for storage settings. **Connect** signs an existing account back in.

Use **Configure → Rename alias** or the following commands with `manage` and unrestricted access to this account. Review the preview and use its single-use confirmation within five minutes.

```sh
chatmirror accounts rename --account demo --new-alias demo-wa
chatmirror accounts rename --account demo --new-alias demo-wa --confirmation TOKEN
```

The standard provider directory moves to the new alias. A custom mirror stays in place. The private session moves with the alias. Existing explicit profile scopes follow it, while wildcard grants still include future accounts. The operation refuses pre-existing destinations or grants for the new alias. Paused and offline accounts keep their state.

During a history import, **C → Rename alias** asks before interrupting synchronization. Press **Enter** to cancel or **Y** to continue. Finish pairing, sending and attachment transfers first. If the preview changes, review it again. Once confirmed, the service briefly blocks new requests, closes the selected provider without logging out and waits up to 30 seconds for the close and history reader. A timeout leaves the alias unchanged. Wait for disconnection to finish before retrying. If the status says `restart required`, restart ChatMirror first.

After changing the alias, ChatMirror requests a new connection for a previously running account. Press **Enter** on the main menu or run `chatmirror accounts list`. The rename is already saved even if the network is unavailable. Check `retrying` or `login required` under the **new** alias. A successful connection starts the normal history pass using the saved window and last completed checkpoint. Failed downloads stay as they were. Use **Sync → Resume** only if you also want to retry them.

After an interruption, start the same installation with the same private storage and mirror mounted. Recovery runs before synchronization. Keep the index, profiles, sessions and mirror together in backups.

## Consolidate WhatsApp direct chats

The phone address and the linked ID (LID) can describe one conversation. ChatMirror accepts a pair only when the same local WhatsApp session confirms it in both directions. It never derives a phone number from a LID. Groups, channels, Telegram and unverified identities stay separate.

New accounts use the LID for a verified pair from the first message. If verification arrives after messages have already been archived, review them with the same offline command used for upgrades. Upgrading alone keeps existing folders and IDs. For every account to convert, as the local owner:

1. Stop the service or quit the interactive process. Stop any other writers to this mirror. Back up the private directory and corresponding mirror together, including the login. Use the same environment, system user and mounted filesystems throughout.
2. Run `chatmirror chats consolidate --account demo-wa`. This takes the exclusive application lock without contacting WhatsApp. It first writes the daily pages that still wait, which can be all of them after an upgrade. Review counts for pairs, single conversations, contacts without messages, duplicates, saved attachments and conflicts. `required` estimates extra mirror and index space in bytes in addition to the configured free-space reserve. No folders move during preview.
3. Use `chatmirror chats consolidate --account demo-wa --confirmation TOKEN` within five minutes. The preview must still match. Only eligible pairs are processed. No token is needed when everything is already current. A repeat preview shows the remaining work.
4. Restart synchronization. Use `chatmirror chats list --account demo-wa` to refresh IDs. The local owner can inspect the private conversion table with `chatmirror chats map --account demo-wa --limit 100 --offset 0`. Treat the results as private. Existing clients must replace retired chat IDs. Keep send request keys when checking receipts.

Verified folders use `Name - phone-stableSuffix`, or `phone-stableSuffix` without a useful name. A later contact rename leaves the path stable. When a person changes numbers, the conversation stays with the linked ID and shows the new number. The operation verifies Markdown against the index, checks attachment copies by digest, rebuilds daily pages in UTC order and swaps prepared directories with a recovery journal. No history download or new pairing is required. Restart with the same version to recover after interruption. Do not remove staging directories by hand.

A conflict leaves that pair untouched. Review the reported suffix and reason. Examples include divergent copies of a message, untracked files, different profile grants or conversation-specific cleanup boundaries. Never broaden access or erase a cleanup boundary just to force a match. Account-wide cleanup boundaries remain in effect. A backup restore must include both private state and the matching mirror.

## Find a conversation

In **M → account → L**, recent conversations are ordered by the newest archived message, in UTC. Select a row number to read, the newest message first. There, **N** shows older ones, and **E** reacts or **R** replies to a message by its number. Press Enter to return to the same filter and page. In the list, **N** and **P** move between pages. **C** shows contacts without messages, **R** returns to recent chats, **I** toggles exact identifiers and **B** goes back. Short suffixes distinguish unnamed or repeated labels. **/** searches all permitted names and known phone numbers. Use **F** in the Messages menu for text. Sending and replying ask for a confirmation at the end. A reaction leaves when you choose the emoji. An empty answer cancels at any step.

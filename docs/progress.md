# Implementation record

- Storage foundation. TypeScript with native Node execution, SQLite, separate private and mirror paths.
- Daily projections, attachment downloads, reindexing and three cleanup modes. Verified with synthetic messages.
- Independent provider adapters and session lifecycle. SQLite initialization and content filtering checked offline. Real pairings remain a separate test.
- Terminal and headless modes share a private socket. Tested three simulated accounts, scoped permissions, retries, uncertain sends and the SSH gateway with a local throwaway server.
- Documented the interactive and headless workflows, private storage, cleanup semantics and remote access. Continuous verification uses synthetic data only.
- Validated pause and resume, scoped receipts, cleanup during a download, transcript boundaries and protected WhatsApp content. A live, isolated WhatsApp handshake rendered a QR code without linking a device.
- Terminal messages and conversations now have paged, readable views. Confirmed no-account startup and safeguards for private storage with an isolated test home.
- Confirmed that a live WhatsApp phone pairing request can return a code. Added offline tests of client selection and safe failure handling. A code alone does not prove a completed link.

## 1.1.0

- Added reaction summaries and observed history to daily pages and message records. Offline tests cover WhatsApp event replay, Telegram visibility and totals, reindexing, cleanup, access scopes and terminal, RPC and MCP reads.
- Verified an in-place upgrade with a synthetic database and Markdown page written by 1.0.0. The existing page stayed byte-identical until a new event changed it.
- Scoped an `htmlparser2` override to `@mtcute/html-parser` so the Telegram dependency tree can use `domutils` 4.1.2. Revisit the override when the upstream parser accepts the updated dependency.

## 1.1.1

- Match direct WhatsApp reactions across verified phone and LID addresses. Keep the sender consistent for later changes and removals. Tests cover both directions, out-of-order delivery, stale mappings and identical message IDs in separate chats.

## 1.2.0

- Grouped status and import details by account. Clarified refresh, history extension, sign-in prompts and shutdown.
- Added immediate alias validation and confirmed rename across the terminal, CLI, RPC and MCP. Recovery covers private sessions, directories, profiles and the index.
- Added an offline preview and migration for verified WhatsApp conversations. Tested synthetic archives written by 1.0.0 and 1.1.1, including observed reactions in 1.1.1.
- Added paginated, read-only conversation selection and scoped name and phone search. The original JSON list remains available.

## 1.2.1

- Allow a confirmed alias change during history import. Wait for the selected provider and import to stop, preserve the login and archive, and report reconnection separately.
- Tested both providers with synthetic imports, including cancellation, late callbacks, failed and delayed closes, destination conflicts, shutdown and network failure after commit.

## 1.3.0

- Added the [optional local web interface](./web.md) for conversations and account management. Terminal and headless startup honor the same owner preference. Existing installations stay off until enabled.
- Tested persistence, port conflicts, gateway restrictions, request checks, media, pairing and receipt recovery with fake providers. Desktop and mobile Chromium tests exercise account changes, replies, search, attachments and an interrupted response.

## 1.4.0

- Added [email inboxes](./operations.md#email-inboxes) over IMAP as a third, receive-only provider, with the same folders, search, permissions and limits as the others. No database migration is needed.
- Added `messages.delete` to the terminal, CLI, RPC, MCP and web interface, under the existing `cleanup` permission. A preview and its confirmation move emails to the Trash of the server and remove the local copies.
- Tested with a synthetic IMAP server over TLS. The cases cover exact attachments, live arrival, a read-only inbox, lost connections, incomplete listings, refused logins, untrusted certificates, renumbered inboxes, expired copies, deletion scopes, missing or old text encodings and hostile HTML. Also checked against a disposable Dovecot server with invented emails.
- Files of one message and messages of the same second now appear in the web interface in the order of the daily page.

## 1.5.0

- WhatsApp messages are written to disk as they arrive and leave that queue only once archived. Before, a message that waited for a stopped ChatMirror, or an import interrupted by a pause, a rename or a crash, could be confirmed to WhatsApp and lost. Edits and deletions of waiting messages are applied too.
- A contact who changes numbers keeps being archived. Only the author can change or delete a message here. Without its folder, an account stops and says so instead of starting an empty archive.
- Only a login that the provider refuses is erased. Telegram logins ended on the phone are noticed. The Telegram import waits as long as Telegram asks and skips no conversation. The phone is asked only for the part of a WhatsApp conversation that is missing, and warnings leave after a clean pass.
- Attachments are tried again by themselves, and one that fails or does not fit no longer holds the others. Added `attachments.retry` to ask for the failed ones a few at a time.
- Telegram conversations whose owner forbids saving their content are skipped as a whole. Messages sent to a WhatsApp conversation with a timer disappear there as any other, and keep no copy here.
- A refused message says why, and one that found no connection never leaves later by itself. Phone numbers may have spaces, dashes and parentheses, and the recipient is checked before writing. In the web interface, messages leave in the background, also over a slow line or across a restart of the service, and each conversation keeps its draft. **Send** works again in the terminal menu.
- WhatsApp buttons, lists, polls, places, contacts and calls are saved as readable text. Names chosen by groups and people reach the list. Messages of the same second keep the order in which they were sent.
- Tested with synthetic WhatsApp and Telegram servers that speak the real protocols. The cases cover waiting messages, interruptions in the middle of an import, refused and ended logins, long waits, wrong codes, expired files, lost answers and refused sends. The new tables are ignored by 1.4.0, so an update can be undone.

## 1.6.0

- Reworked the flows of the [web interface](./web.md) and kept its look. Each account card says what is happening and brings the button that solves it. **Manage** goes from everyday to advanced, with the space limit in GB and older messages by period.
- The list shows the last message of each conversation and how many arrived since the last visit of the browser. Nothing is marked as read at the provider. One search finds people and messages and marks the words it found.
- Search ignores accents and capitals and finds file names, also in the terminal, CLI, RPC and MCP. Names match with their words in any order, and an exact name comes first.
- Photos, audio and video show inside the conversation. An update changes only what is new, so it does not close a photo, stop audio, clear a selection or move the text being read. An idle page only asks whether something changed.
- The Back button of the browser returns to the screen before, one dialog at a time. Dialogs start on the first field, Enter confirms and Back finds everything as it was typed. A click or a key still pressed from the step before never answers a question. On a touch screen, Return breaks the line and every control has room for a finger.
- Access profiles choose accounts and conversations from lists, instead of typed IDs.
- The imported history of WhatsApp groups now tells who wrote each message. It came without the author before, which also kept the phone from sending old files of groups. The first start asks for those groups once more. Names take the place of addresses in groups and reactions, on every screen and in the pages.
- Old WhatsApp files are asked from the phone one every ten seconds, in a queue that does not hold the others. The reason of a failure stays with the file. A file that a person asks for goes first. A file that the phone no longer has leaves the queue for good, and a phone that does not answer is left alone for a while.
- Files no longer take the last space of the disk or of the quota. Before, one group with many large files could fill the disk, and then every account paused. Files now stop 256 MiB earlier and messages go on. A file above 20 MiB also waits while smaller ones still need the space.
- Tested in Chromium at desktop and phone sizes with fake providers, including keyboard use, reloads, dropped connections and updates in the middle of reading, writing and choosing.

## 1.6.1

- An old WhatsApp file whose address expired is asked from the phone, as one that WhatsApp deleted already was. Before, it only failed, and most old files are in this case.
- Many phones encrypt an old file again before they send it, with a key that they do not tell their linked devices. Only the phone can open such a file. It now counts as `gone` with this reason, instead of being asked again for days, and after ten of them in a row the phone is left alone. **Manage** says that these files may still open on the phone, and `attachments retry` with `--chat` asks for them again.
- WhatsApp keeps a file for two weeks at least, so a newer one that it refuses is only tried again there. The phone is asked for it when a person wants it.
- When the phone takes long to say that it no longer has a file, that counts too. Before, it was asked for the same file for weeks.
- A file that was given up is asked for again when WhatsApp brings another address for it.
- A message with the ID of an older one from somebody else no longer puts its file there.
- A large file no longer waits for the space of small ones that the limit of their own account will not let in.
- Tested with a synthetic WhatsApp server. The cases cover expired addresses, deleted files, copies with another key, late answers, damaged downloads and dropped connections.

## 1.7.0

- Added [what to keep](./operations.md#what-to-keep), for each type of chat and for each chat: everything, only the text, or nothing. Before, one large channel could ask for terabytes, and the only way out was a limit for the whole account. Nothing changes until somebody chooses.
- A chat that keeps only text shows the name and size of each file, and one comes when a person asks for it. The files that nobody asked for leave the queue, and another choice brings them back.
- Of a chat that keeps nothing, no new message is saved. After another choice, the Telegram import reads what arrived in the meantime. WhatsApp cannot repeat it, and every screen warns before.
- Added `chats.usage`, `chats.keep` and `attachments.release` to the terminal, CLI, RPC, MCP and web interface, under the existing permissions. The page and the menu show where the space goes, the largest first, and offer to delete the files that a chat no longer keeps.
- The choice follows a person from the phone address to the linked ID, and an account to its new name. While the archive has one conversation for each address, a choice is for both. After a version that ignores it, the queue follows the choice again.
- Many files leave the disk in small steps. Before, deleting thousands of them at once stopped the whole program for some seconds. A file that is asked for again in the meantime stays.
- A file that a person asked for goes on being wanted after **Resume**, and a message that was deleted before its file came says so.
- The new table is ignored by earlier versions, so an update can be undone. Tested with fake providers, a synthetic Telegram server and Chromium at desktop and phone sizes, including slow answers and keyboard use.

## 1.8.0

- Added [reactions](./operations.md#react) to WhatsApp and Telegram messages, from the page, the terminal, CLI, RPC and MCP, under the permission to send. Before, they could only be read. Another emoji takes the place of the own one, and `none` removes it.
- Added `chats.reactions`, with the emojis that a chat takes. On Telegram each chat has its own list. The library leaves out the one of small groups, so it is read from the answer itself.
- A reaction enters the archive after the provider accepts it, also when WhatsApp answers late. A refusal comes with its reason and changes nothing.
- The terminal numbers the messages that it shows, twelve at a time, and reacts or replies to one by its number. Before, a reply needed the exact IDs.
- On the page, the own reaction is marked, and the details of a message say **You** instead of `me`. Red hearts and others that Telegram writes without color have it back.
- A partial state of Telegram, which is alike for everybody, no longer hides the own reaction. Reactions that were all taken away while ChatMirror was off leave here at the next import, which reads the last day of each chat again. The same emoji from two phones counts together, with or without the mark for its color.
- Files that wait for space come as soon as others are deleted here, in every account. Before, they waited up to an hour.
- The archive has the same format, so an update can be undone. Tested with synthetic WhatsApp and Telegram servers, and in Chromium at desktop and phone sizes, including slow answers, refusals, dropped connections and keyboard use.

## 1.9.0

- Windows, other systems and a Node.js too old to read the program now get the reason and what to do, before anything loads or any file is created. Tested on real old versions of Node.js and on Windows.
- It also opens on a Mac, with a notice that each version is tested on Linux only. The whole suite passed there once, before the last changes to `npm run destroy`. The path of the control socket is shorter there, and the error now says so.
- The opening and the headless start show the real path of the messages and of the logins, also as Windows writes it under WSL. Each account shows its folder.
- `npm run destroy` erases everything from the computer after one confirmation. Outside the folder of the program, it only erases names that ChatMirror writes, checks that each one is gone and lists what stays. Tested in a real terminal without a network, with the app open, a service that restarts it, a frozen process, a damaged database, a full disk, a disk that is not connected, folders without permission, links, files that ChatMirror did not make, another installation, a program that writes there meanwhile and a cut halfway, and then in thousands of random combinations of most of these. The sign-out was tested against simulated servers only.
- A sign-out from WhatsApp now waits until the connection ends, so that it is not lost when the process ends right after. If WhatsApp does not answer, ChatMirror no longer says that it signed out.
- The copy that the WhatsApp library makes of a file on its way out now stays in the private folder. Before, a sudden end could leave it in the temporary folder of the system.
- Starting without the packages now says to run `npm install`.

## 1.10.0

- Added [Activity](./operations.md#activity), a log of who used ChatMirror, a person or an AI, and for what. The page shows it at the top, and `activity.list` gives it to the local owner in the CLI, RPC and MCP. Before, nobody could tell what a program had read or done here.
- The service tells a person from an AI by the way in: the page and the menu in a terminal, or a command, an SSH profile and MCP. What a program says about itself never makes it a person, nor does writing into the menu without a terminal. There is no new permission and no login.
- An action has its line before it begins, so that one that was interrupted shows too. What may already be done in part never shows as something that was not. A late answer of the provider completes its line. Readings of the same conversation within an hour share one line, and a conversation that stays open on the page is one reading.
- The log never has the text of a message, what was searched, file names, passwords or codes, only the addresses of chats. Their names come from the archive when somebody looks. Lines leave after a year.
- A problem with the log never holds back what was asked for. Its lines are no news for an open page, which goes on asking only whether something changed.
- The new table is ignored by earlier versions, so an update can be undone. Tested with fake providers through every way in, including a real terminal, and in Chromium at desktop and phone sizes, including slow and lost answers and keyboard use.

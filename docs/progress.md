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

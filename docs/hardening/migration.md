# Migration notes (upstream v0.9.2 → hardened fork)

Every deliberate behaviour or contract change is listed here. Tool names,
input schemas and result shapes otherwise stay compatible with upstream
v0.9.2 (enforced by `test/tool-contract.test.cjs` and the native parity run).

## Stage 0 – fork identity

| Change | Effect for users | Migration |
|---|---|---|
| New add-on ID, name "Thunderbird MCP (hardened fork)" | installs as a separate add-on | uninstall upstream (recommended) and install the fork XPI |
| No automatic updates | Thunderbird never updates the fork by itself | install new builds manually; keep the previous XPI for rollback |
| Preferences moved to `extensions.thunderbird-mcp-hardened.*` | upstream settings are **not** inherited: account/tool restrictions, `blockSkipReview`, encrypted-mail, calendar/address-book opt-ins, filter-send opt-in, stable token, listen-all all start at the fork's defaults | re-apply the desired settings on the fork's options page |
| Port range 8775–8784 (was 8765–8774); ports already served by another listener are skipped | direct HTTP clients configured for `127.0.0.1:8765` stop reaching the fork | update the URL (the bridge discovers the port automatically) |
| Discovery file `<TmpD>/thunderbird-mcp-hardened/connection.json` | bridges/scripts pinned via `THUNDERBIRD_MCP_CONNECTION_FILE` to the old path fail | point the variable at the new path or remove it |
| Attachment exports in `<TmpD>/thunderbird-mcp-hardened-exports/<message>/<file>` | exported paths change; re-attaching exports keeps working | none |
| Runtime directory refused as an attachment source; `connection.json` refused in any `thunderbird-mcp*` directory | attaching discovery/staging files fails | none (these were never legitimate attachments) |
| `resource://` alias no longer readable by web content | none for legitimate use | none |

## Stage 2 – targeted security fixes

| Change | Effect for users | Migration |
|---|---|---|
| External/detached attachments (`X-Mozilla-External-Attachment-URL`) are never fetched; bytes come only from the message's own part URLs | such attachments are reported with `external: true` and an `error` (additive fields) instead of being exported or shown as images; previously the referenced HTTP/file/UNC location was fetched with system privileges | export the real file from its original location yourself if needed |
| Direct forward (`skipReview: true`) refuses originals with external/detached attachments, and originals whose attachment cannot be read from the message | previously the external location was fetched and mailed; unreadable attachments were dropped silently | use `skipReview: false` (native review forward) |
| Filter Reply templates must be a unique message in an accessible Templates folder (create, update incl. retained actions, `applyFilters`) | rules with other templates are refused; `applyFilters` skips them with reason `inaccessible-template`; disabling and deleting stay possible | pick a template from an allowed account's Templates folder |
| `updateTask` only changes tasks; `updateEvent`/`deleteEvent` only events; unknown item kinds are refused | an event ID passed to `updateTask` (or a task ID to the event tools) now fails | use the matching tool |
| Tasks with attendees other than the calendar user follow Block `skipReview` like meetings | such tasks are read-only via MCP while the block is on | disable the block deliberately if needed |
| `saveDraft` authorizes the identity's real Drafts destination before every save (exists, accessible, Drafts flag) | new drafts are refused when the identity saves into a restricted account, a missing folder or a folder without the Drafts flag; previously only replacements were checked | configure the identity's Drafts folder in an allowed account |
| An ambiguous Message-ID (several messages in the folder) is refused by all message tools | previously an arbitrary match was read/changed/deleted | pass one of the `candidates` references from the error (Stage 5) |

## Stage 4 – paired clients and positive permissions

| Change | Effect for users | Migration |
|---|---|---|
| No shared token any more: each MCP client is paired in Options > Clients and gets its own token (shown once, only a SHA-256 verifier is stored) | after the update every request gets HTTP 403 until a client is paired; the stable-token setting and the "current token" display are gone | pair each client and put its token into its configuration |
| `connection.json` holds only `{port, pid}`; a leftover `token` field from older versions is rewritten away | scripts that read the token from the file (`jq -r .token`) stop working | read the token from your own configuration instead |
| The bridge reads the token from `THUNDERBIRD_MCP_TOKEN` or `THUNDERBIRD_MCP_TOKEN_FILE` | the bridge refuses to forward without it (`No client token configured`) | add the variable to the MCP client configuration |
| Each call needs the capabilities of its effect (tool **and** arguments); `tools/list` shows only usable tools | a client without a capability gets `Not permitted for client "<name>": requires <capability>` | grant the capability or pick another profile |
| Per-client account list (explicit keys, no wildcard) and calendar/address-book grants, on top of the global settings | a client sees only its accounts; calendar and contact tools need the grant; `getAccountAccess` reports `restricted` when the client sees fewer than all accounts | tick the accounts and grants for the client |
| Attachments the bridge reads from local paths need `files.attach` (the bridge marks such requests) | the `drafts` profile cannot attach local files | use a `custom` profile with `files.attach` if needed |
| State-dependent checks: permanent deletion (from Trash, IMAP without move-to-Trash, Drafts without Trash) needs `mail.deletePermanent`; `applyFilters` skips rules whose actions the client may not perform (reason `missing-capability`); changing a stored rule other than disabling it needs its actions' capabilities; changing or deleting meetings and assigned tasks with attendees needs `calendar.schedule` | such calls are refused for clients without the capability, even with Block `skipReview` off | grant the capability to clients that need it |
| Calls of different clients never run concurrently (fair queue); calls of one client may | heavy parallel use by several clients is serialised | none |
| A corrupt client list admits no client; the settings page offers "Remove all clients" | all requests get 403 until repaired | remove all clients and pair again |
| Revocation and changed rights apply to the next request | calls already running finish; calls still waiting for another client's call are refused without effect if their client was removed or changed meanwhile | retry after re-pairing |
| Forward filter rules need an accessible account with its own identity (Thunderbird would otherwise send from the default account); Delete rules need `mail.deletePermanent` where they delete permanently (Trash, IMAP without move-to-Trash) | such rules are refused on create/update; `applyFilters` skips them (`unauthorized-sender` / `missing-capability`) | add an identity to the account or grant the capability |
| Inline Forward rules (Thunderbird default `mail.forward_message_mode = 2`) only while every identity belongs to an account the client may use; Forward/Reply rules also need POP accounts that deliver into the account; IMAP move-to-Trash without a Trash-flagged folder counts as permanent deletion; review windows whose actual identity belongs to a restricted account are closed with an error | restricted clients cannot create such rules or open such windows | forward as attachment, grant the accounts, or flag the Trash folder |
| Direct sends and sending filter rules require the identity's Sent folder to be in an accessible account; deletions on Exchange (EWS/Graph) and unknown server types need `mail.deletePermanent` | restricted clients are refused when a copy or deletion would leave their scope | adjust the identity's Sent folder or grant the capability/account |
| Direct sends also require every Sent-folder fallback and the Post-outgoing filters of the Sent copy's account to stay within the client's rights; review windows are closed when autosave would write into a restricted Drafts folder | restricted clients are refused in such configurations | fix the identity's folder settings, adjust the filter, or grant the account |
| Sends (direct and by Forward/Reply rules) by clients without `contacts.write` and address-book access are refused when Thunderbird's address collection would add or change contacts (default: on); sending rules also check the Post-outgoing filters their sends trigger | a restricted sending client may need the contacts grant | grant `contacts.write` and address books, or turn off `mail.collect_email_address_outgoing` |

## Stage 5 – resource and action model

| Change | Effect for users | Migration |
|---|---|---|
| Ambiguous Message-ID errors list `candidates` with `msgref:<key>:<token>:<Message-ID>` references (valid until Thunderbird or the add-on restarts); every `messageId` input accepts them | an ambiguous call can be repeated with the chosen reference | none (additive) |
| Rules created/changed through MCP are registered; revoking a client disables its unchanged registered Forward/Reply rules and reports changed ones | revocation can stop automatic forwarding set up by that client | review the conflicts shown in the options page |
| Changing, reordering or deleting rules not created through MCP needs `filters.foreign` | clients paired before Stage 5 with an explicit capability list cannot change the user's own rules | grant `filters.foreign` where wanted |
| Sending, draft and calendar-write results carry `operationState` (`opened-for-review`, `submitted`, `queued`, `completed`, `failed`, `unknown`) | additive; some error texts gain a hint when the outcome is unknown | treat `unknown` as "check before retrying", never as "failed" |
| Path attachments are copied when the call is made; the review window and the sent mail use that copy | changing the file after the call no longer changes the mail; a file that changes while it is read is refused | attach the final version of the file |
| Renaming, moving or deleting a folder that a filter rule not created through MCP moves or copies into (or a parent of such a folder) needs `filters.foreign`; it is refused if a rule of an account the client may not use targets it | Thunderbird rewrites those rules' targets; clients paired before Stage 5 lack the capability, and rules created through MCP before Stage 5 are not registered, so such folders are refused for them | grant `filters.foreign` where wanted |
| Optional diagnostic log (Options > Diagnostic Log), off by default | none unless switched on; then `<profile>/thunderbird-mcp-hardened/diagnostic.log` with entries holding only fixed categories and numbers | switch on to report problems |

## After Stage 6 – usability and results

| Change | Effect for users | Migration |
|---|---|---|
| Failed tool calls return a normal result with `isError: true` and `{"error": …}` as text, from the extension and the bridge; previously many were JSON-RPC errors (`-32000`) | clients show the reason to the model instead of a protocol error | scripts: check `result.isError` instead of `error` |
| A missing or unknown tool name is the JSON-RPC error `-32602`; the bridge uses `-32700` only for input that is not JSON | error codes changed | none for MCP clients |
| `getRecentMessages` without `folderPath` reads the Inboxes of the accessible accounts (with ordinary subfolders), as its description always said; previously every folder including Sent, Trash and Junk | other folders no longer appear | pass `folderPath` |
| `searchMessages` and `getRecentMessages` read the newest messages of a folder first (`searchMessages` with `sortOrder: "asc"` the oldest, `searchBody` by relevance); the 10,000-match limit of `getRecentMessages` is gone, its time budget is the same 20 seconds, and Thunderbird stays responsive meanwhile | incomplete results cover the recent messages | none |
| Unreadable `startDate`/`endDate` and unknown `sortOrder` values are errors; previously they were ignored | a typo no longer returns unfiltered results | send ISO 8601 dates and `asc`/`desc` |
| An incomplete plain array is followed by a second text block `Incomplete result (truncated): …` | additive; the first block is still the array | none; read only the first block if you parse it |
| New arguments: `format: "table"` for both searches, `maxBodyChars` for `getMessage`/`getMessages`, `bodyOffset` for `getMessage` | additive | none |
| New tools `listTags` (needs `mail.metadata`) and `deleteTask` (needs `calendar.read` and `calendar.write`, plus `calendar.schedule` for tasks with other attendees) | clients with these capabilities see two more tools | disable them in the settings page if unwanted |
| Tool results are compact JSON (no indentation), and `tools/list` also carries each tool's title and MCP behaviour hints (`annotations`) | fewer tokens; clients may use the hints to decide when to ask | none |
| The bridge announces `tools.listChanged` and sends `notifications/tools/list_changed` once Thunderbird becomes reachable after a failed `tools/list` | tools appear without reconnecting | none |
| Rights of a paired client can be edited; taking away `filters.autosend` or an account disables all unchanged Forward/Reply rules this client registered, because a rule in one account can use others | such rules stop, like on revocation | enable the rule in Thunderbird if it should go on |
| Revoke, New token, Remove all clients and Delete exports need a second click | one more click | none |
| Options > Exported Attachments deletes the files `saveAttachments` wrote | nothing is deleted unless you click | none |

## After the bugs and security audit

| Change | Effect for users | Migration |
|---|---|---|
| Requests with an impossible port or location (`Host: localhost:99999`, `CONNECT`) are answered with 400; an internal error answers 500. Previously each could stop the server until the add-on was restarted | the server keeps running; if the listener ever stops by itself, the connection file is removed and the options page shows it | none |
| Direct sending (`skipReview: true`) is refused for identities that encrypt or sign by default, `saveDraft` for identities that encrypt drafts, and direct reply/forward for encrypted or opaque-signed originals, also with encrypted-message access on | nothing leaves unencrypted that Thunderbird would have encrypted | use the review window (`skipReview: false`) |
| `renameFolder`, `moveFolder` and `deleteFolder` refuse special folders and account roots; `moveFolder` and `deleteFolder` also folders that contain one; `moveFolder` refuses another account | as in Thunderbird's own menus | none |
| Moving messages or folders into Trash (`updateMessage` with `moveTo`, `moveFolder`, filter rules with `moveToFolder`) needs `mail.delete` | clients with `mail.move` only cannot delete by moving | grant `mail.delete` where wanted |
| `null` in optional arguments means "not given" (exceptions: `showAs`, `recurrence` of `updateEvent`); previously it could clear a field or set a date to 1970 | clients that fill every argument with `null` no longer change other fields | pass an empty string to clear `dueDate`, `status`, `location` or `description`, and `0` for a task's `priority` |
| A call that waits more than 20 seconds for another client's call is refused ("nothing was done"); previously it could run after the bridge had reported a timeout | no late, repeated changes | repeat the call |
| The bridge reports "The outcome is unknown" for a lost or timed-out response of every tool that changes something, not only for sending and drafts | clients do not repeat a change that may have happened | check in Thunderbird first |
| `applyFilters` runs nothing if the client may not run one of the enabled Manual rules, and lists those in `blocked`; previously it skipped them and ran the rules after them | a later rule no longer deletes or forwards what a blocked rule would have kept | disable such rules, or grant the rights they need |
| Filter conditions on `status` accept only 1, 2, 4, 4096 and 65536; Thunderbird loses other combinations when it saves the rule | combinations are refused instead of turning into another condition | use one condition per status |
| `saveDraft` with `replaceMessageId` saves the new draft and then deletes the old one permanently; previously the old draft stayed in local folders and the new one appeared under the old subject and message ID | one draft is left, with the new content | the new draft has its own message ID; look it up before replacing it again |
| Direct replies (`skipReview: true`) go to the recipients Thunderbird's own reply chooses (`Reply-To`, `Mail-Reply-To`, `Mail-Followup-To`); previously always to the sender in `From` | replies to contact forms and lists reach the right address | pass `to` to choose the recipient |
| A message that Thunderbird does not finish loading is given up after 25 seconds (reading) or 60 seconds (direct reply/forward, `saveAsDraft`); `getMessages` then skips the remaining messages | other clients are no longer blocked without limit; a late answer sends nothing | try again later |
| Direct mail (`skipReview: true`) and drafts carry the identity's Reply-To and automatic Cc/Bcc, and direct replies the whole `References` list; previously only the compose window added them | the addresses set in the account settings receive direct mail too | remove the automatic Cc/Bcc from the identity if unwanted |
| `endDate` of an all-day `createEvent` is the last day and included, as in `listEvents` and `updateEvent`; previously the event ended the day before | events are no longer a day short | clients that added a day themselves must stop doing so |
| `deleteMessages` and `updateMessage` handle a message listed twice once | counts name different messages | none |
| `updateMessage` refuses accounts and search folders as `copyTo`/`moveTo` | an error instead of a success that stored nothing | use a folder from `listFolders` |
| `emptyTrash` and `emptyJunk` return an error with the `failed` folders if one could not be emptied | partial failures are visible | repeat, or check in Thunderbird |
| `searchBody` with `folderPath` no longer includes folders whose name merely begins the same, and follows `includeSubfolders: false` | fewer wrong hits | none |
| `listTasks` sorts all tasks before applying `maxResults` and names calendars it could not read in a second text block (an error if none could be read) | the most urgent tasks are never missing | none |
| `rawSource` is refused for messages over 50 MiB | Thunderbird stays responsive | save the message in Thunderbird |
| Rule names appear in results and errors only for clients with `filters.read`, others see `filter 2`; `displayMessage` returns the subject only with `mail.metadata` | no names without the right to read them | grant the right where wanted |
| More attachment paths are refused: `.ppk`, `.p8`, `.pkcs12`, `.jks`, `.keystore`, `.kdb`, `.ovpn`, Terraform state, Thunderbird profiles and mail folders stored elsewhere | such files cannot be sent by a client | attach them in Thunderbird |
| `text` and `markdown` also drop text in a font of at most 1px and more invisible characters, but keep readable text inside containers of font size 0 (many newsletters); quotes nested more than 20 deep get no further `>` | newsletters are no longer empty | none |
| Event and task times are kept when Thunderbird's time zone differs from the system's; previously they were shifted by the difference. Times without offset (`2030-08-01T10:00:00`) mean Thunderbird's time zone | correct times; none where both zones are the same | none |

# Chat refinements verification — 29 November 2026

## Automated checks

Final staged source passed `npm test`: **74 tests, 0 failures (47 client + 27 server)**. `npm run build` completed successfully with Vite 7.3.8. Node 24.14.1, npm 11.11.0 and MongoDB 8.2.7 were used. No new dependencies. Integration tests use disposable `relay_test_*` databases.

The refinements add regression coverage for sender-only text/poll/voice deletion, private DM deletion events, reply body preservation without the old quote, history/search/pins/stars/unread/previews, audio cleanup, restart and idempotent retry protection, concurrent mutation ordering, and stale client responses. Rejoining reconciles only the sender's pending IDs in batches of 100 before revealing the outbox; genuinely uncommitted sends remain available for manual retry. General edits preserve its stable ID and legacy permissions elsewhere. Membership tests cover account validation, deduplication, the 200-member cap, protected owner/admin roles and membership without promotion. Directory tests include online accounts beyond the offline result limit.

## Browser checks

Used isolated API 4112, Vite 5190 and MongoDB `relay_refinements_preview`, with synthetic QA accounts. No existing live message was deleted or used as a fixture.

- Renamed General to Community through its pencil, retaining the same room. The edit dialog explains its shared editable status.
- Created Design team with QA Admin selected from account suggestions. Added QA Peer in settings. Both were ordinary members; the non-admin account had no edit pencil. The settings explicitly say the room remains public.
- Sent a test message, pinned/starred it from the other account and replied to it. Sender confirmed Delete for everyone. Both open clients lost the original row entirely with no deletion placeholder; the reply body remained without its quote.
- Verified the other account's Pins and Starred panels were empty and search returned no match for the deleted text. Reloading retained the deletion.
- Personal chat suggestions showed online accounts first, unique handles and offline accounts. Signing out the other test account changed its status in the already-open picker without entering a new query. Selecting it opened the personal conversation.
- Inspected desktop at 1408×880 and mobile at 390×844. Search sits left and Pins/Starred right; the room pencil is visible. The keyboard caption is absent visually while an accessible keyboard hint remains. Mobile clientWidth and scrollWidth were both 390, with no horizontal overflow.

Synthetic-account captures: [desktop](screenshots/refinements-desktop.jpg), [mobile](screenshots/refinements-mobile.jpg), [room creation](screenshots/refinements-create-room.jpg), [member settings](screenshots/refinements-members.jpg).

## Independent review

Engineering review found three concrete issues: deleted uncertain sends retained after reconnect, a delayed direct-room response restoring an old preview, and stale presence in an open picker. Each was fixed with regression coverage. A bounded re-review found all three resolved and no blockers. The separate screenshot review returned **Ship**, with no blocking clipping or readability defect.

## Release preservation and limits

A private live database backup was restored into a disposable database and opened twice with the new code; all four users, three rooms and five messages retained their original IDs and content. Final cutover: the previous API and Vite were stopped before taking the fresh private MongoDB/source backups. Restoring that backup and opening it twice passed. After promoting the exact tested source and production bundle, the live API and frontend restarted on 4100/5178. Verification confirmed **all four users, three rooms and five messages were preserved**, with matching prior content and IDs. API health, production HTML and Vite HTML each returned HTTP 200. The existing browser session restored its original General conversation and the new pencil opened editable settings; no live room or message content was changed during verification. Temporary browser previews and isolated preview servers were closed. The refreshed source ZIP excludes runtime data, credentials, dependencies and build output.

Physical microphone capture, screen-reader operation, physical mobile devices, load/multi-node deployment and public hosting were not tested for this refinement. Existing generated-audio and recorder tests remain. Public room member lists are informational; rooms remain public and adding a member does not grant admin access. General metadata is editable by every authenticated session, including guests.

---

# Earlier account and messaging upgrade — 29 November 2026

## Automated checks

Final staged source was checked with Node 24.14.1, npm 11.11.0 and local MongoDB 8.2.7:

```text
npm test       51 passed, 0 failed (33 client + 18 server)
npm run build  Vite 7.3.8 production build succeeded
```

No dependencies were added for this upgrade. Server tests use random `relay_test_*` databases and remove only their own fixtures.

Coverage includes legacy index/credential migration, preservation of guest identity/history during registration, login/logout and socket revocation, canonical personal-chat pairs and access denial across HTTP/socket/audio, owner/admin permissions, monotonic read receipts/unread counts, literal search and same-room replies, private stars, pins, reactions, votes, bounded audio and retry conflicts. The original write-before-broadcast, concurrent-send deduplication, room isolation, presence, typing, pagination and restart checks remain.

Client checks cover stale requests, reconnect history gaps, rich retry payloads, receipt/interaction merges, background/obscured read gating, updates to older panel messages, recipient identity with duplicate display names, guest-upgrade session races, authenticated audio requests, and recorder/Blob URL resource cleanup.

The local live database backup was restored into a disposable database and opened twice with the new code. Its three existing users, three rooms and five messages retained their IDs and original content. A separate migration regression inserts a legacy guest after the scan and verifies its credential survives for migration on the next startup.

## Browser checks

The upgraded UI ran on isolated preview ports 4110/5188 and database `relay_upgrade_preview`, with synthetic QA Owner, QA Admin and QA Peer accounts. The live conversation was not used as a fixture.

- Signed into two independent account sessions; both appeared online.
- Created Project lounge, renamed it Project studio and edited its description. Added QA Admin as room admin. The admin could edit details but had no admin-management controls.
- Created a personal chat from the account picker. Sent messages in both directions. The inactive conversation showed an unread badge; visible messages acquired seen labels.
- Replied to a message, added a reaction, pinned it and starred it. Search found the relevant text. Pins appeared in the shared panel; the second account's personal starred list stayed empty.
- Created a two-option poll and voted from both accounts; both votes appeared live.
- Uploaded a generated silent half-second WAV through the authenticated endpoint, sent it as a voice message and played it in the other account. Browser audio reported duration 0.5 seconds, readyState 4, ended true, no error, and a Blob source URL.
- Opened the voice composer and cancelled it without requesting microphone permission.
- At mobile size, opened the rooms drawer and sent a new message from the other account. It remained unread while the drawer obscured the feed. Once the latest message was visible, the unread badge cleared and the sender saw the receipt.
- Inspected desktop and mobile layouts. The mobile document had equal client and scroll widths, with no horizontal overflow. The ice-blue navigation, recipient handles, message tools and settings dialog remained readable.

Captures use synthetic test accounts: [desktop](screenshots/upgrade-desktop.jpg), [mobile](screenshots/upgrade-mobile.jpg), [mobile rooms](screenshots/upgrade-mobile-rooms.jpg), [room settings](screenshots/upgrade-room-settings.jpg).

## Independent review

Engineering review identified and verified fixes for a migration overlap race, unpublished-audio access, receipts behind dialogs, old-message panel updates and ambiguous same-name DM recipients. Concurrent interaction broadcasts now serialize mutation, receipt hydration and publication in the single process, with a 28-write regression. A final panel-reader merge fix preserves fresh server receipts, cached receipts and applicable room markers.

A separate visual reviewer returned **Ship** for the four final screenshots, with no blocking clipping/readability issue.

## Verification limits

Physical microphone capture and the OS permission dialog were not exercised. Recorder lifecycle tests cover late permission, cancellation, track release, duration/size limits and failures; generated audio verifies upload and playback. Screen-reader operation, physical mobile devices, load, multiple application nodes and public hosting were not tested. The app is a local single-process application; README documents deployment and delivery limits.

## Live promotion

Stopped the previous API before taking the final private MongoDB backup and promoting the reviewed source. Restarted the original ports 4100/5178. Post-migration verification confirmed all three existing users, three rooms and five messages retained their original data. API health and production HTML returned HTTP 200. The existing browser session restored successfully, showed the existing conversation, and exposed the account-upgrade option without creating an account on the user's behalf. QA accounts/messages remained only in the isolated preview database.

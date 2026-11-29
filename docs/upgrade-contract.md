# Relay accounts and collaboration upgrade — base contract

Superseded where noted by [Message deletion, room people and layout refinements](refinements-contract.md), particularly General editing, public-room membership and deletion.

User explicitly requested all previously suggested features plus editable public rooms and adding room administrators. They previously delegated remaining implementation choices. Preserve existing users/messages and the ice-blue design; implement now without more approval gates. Work ONLY in this staging checkout until root promotes it.

## Product decisions
- Username/password accounts: username 3–24 ASCII letters, digits or underscore, normalized lowercase; displayName 2–32; password 10–128 characters. Username and display name are separate. No email service/reset flow required.
- Keep guest entry and existing guest tokens working. A signed-in guest can register, preserving their user ID and historical messages. Ordinary registration creates a new user. Users can log out and log into an account from another browser.
- Both users must be registered accounts to start a personal chat. One canonical direct room per pair. Only the pair can list/read/search/join/post/download audio/interact with that room. Public rooms remain open to authenticated guests/accounts.
- New public rooms require an account. Creator is owner. Owner can add/remove registered account admins; owner/admin can edit name/description. Owner cannot be removed. Admins cannot grant admins. Existing built-in/legacy rooms have no recoverable owner and remain readable/chat-able with settings read-only; never assign ownership to the first registrant.
- Pins are shared per room and collaborative (any authorized room participant can pin/unpin); stars are personal to the authenticated user. Reactions, polls, replies, stars, search and voice are available in public rooms and authorized DMs.
- Keep current UTC timestamps, retry deduplication, pagination, presence, drafts, reconnect behavior and API/socket separation. No seeded demo accounts or messages in the live database.

## DTOs
User: `{id,displayName,username:null|string,isGuest:boolean}`. Never return password/token hashes. Member extends User with `{online,lastSeen}`.
Room: existing `{id,name,description,createdAt}` plus `{type:'public'|'direct',ownerId:null|string,adminIds:string[],participants:User[],canManage:boolean,isOwner:boolean,unreadCount:number,lastMessageAt:null|string,lastMessagePreview:string}`. Direct `name` is the other participant's display name for the requesting user. Public participants is `[]` (public access, not explicit membership).
Message: existing fields plus `{type:'text'|'poll'|'voice',replyTo:null|{id,sender:{id,displayName},text,type},reactions:[{emoji,userIds:string[]}],pinned:boolean,pinnedBy:null|User,pinnedAt:null|string,seenBy:User[],poll:null|{question,options:[{id,text,voterIds:string[]}],totalVotes:number},voice:null|{id,mimeType,size,durationMs,url}}`. Text messages default type text. Poll text is its question. Voice text may be empty. For message DTOs returned by stars include `room:{id,name,type}`.
HTTP errors remain `{error:{code,message}}`; socket ack remains `{ok:true,data}` / `{ok:false,error:{code,message}}`. Add FORBIDDEN=403 as appropriate.

## HTTP routes
All except health, guest creation, registration, login require Bearer token.
- Existing `POST /api/sessions {displayName}` remains guest creation.
- `POST /api/auth/register {username,displayName,password}` -> 201 `{token,user}`. Optional existing guest Bearer token upgrades that guest; malformed/non-guest provided token fails rather than creating another user. Do not silently bind by display name. Retire upgraded guest's old credential after issuing a new session and disconnect sockets authenticated by that old credential (no authority added to a stolen legacy token).
- `POST /api/auth/login {username,password}` -> `{token,user}`. Generic invalid-credentials response. Rate limit login/register. Salted async Node scrypt and timing-safe comparison. Session tokens random and stored hashed. Session expiry/revocation enforced for HTTP and every privileged socket event, not handshake only.
- `POST /api/auth/logout` -> `{ok:true}`; revoke just current token and disconnect sockets using it.
- `GET /api/me` -> `{user}` unchanged shape with new user fields.
- `GET /api/users?q=...` -> `{users:User[]}` account directory only, max 30; optional q prefix/substring literal query, exclude caller when useful. For admin picker use registered users.
- `GET /api/rooms` -> `{rooms}` only accessible public and own direct rooms, with authoritative unread counts.
- `POST /api/rooms {name,description?}` -> 201 `{room}` account-only; establishes owner/adminIds.
- `PATCH /api/rooms/:id {name,description}` -> `{room}` owner/admin only, public only, case-insensitive name conflict detection.
- `PUT /api/rooms/:id/admins {userId,admin:boolean}` -> `{room}` owner only; target registered account. Adding same admin/removing missing admin idempotent. Owner can't be removed.
- `POST /api/direct {userId}` -> `{room}` account-only, other registered account, no self-DM, canonical pair reused safely under concurrent requests.
- `GET /api/members` -> `{members}` global roster as before.
- `GET /api/rooms/:id/messages?before=&limit=50` -> `{messages,nextCursor}` stable ascending page; checks room access. Preserve existing cursor format.
- `GET /api/rooms/:id/search?q=&before=&limit=25` -> `{messages,nextCursor}` matches literal text in room, newest-first result page. q 1–100 characters, escape regex metacharacters; max limit 50. Must enforce private room access.
- `POST /api/rooms/:id/read {messageId}` -> `{roomId,user,lastReadMessageId,readAt}`. Message must exist in same authorized room. Marker only moves forward (Mongo ObjectId order); unread counts exclude sender's own messages. A marker counts all prior messages read. `seenBy` computed from other users' markers at/after that message, excluding the message author.
- `PUT /api/messages/:id/reaction {emoji,active:boolean}` -> `{message}`. Allowed emoji: 👍 ❤️ 😂 🎉 😮 😢 🔥. Add/remove actor id atomically and idempotently.
- `PUT /api/messages/:id/vote {optionId}` -> `{message}`. One vote per user, may change vote, valid option only, atomic.
- `PUT /api/messages/:id/pin {pinned:boolean}` -> `{message}`. Shared per room.
- `GET /api/rooms/:id/pins` -> `{messages}` latest 100 pinned, authorization required.
- `PUT /api/messages/:id/star {starred:boolean}` -> `{messageId,starred}` actor-private and idempotent; max 500 saved stars/account.
- `GET /api/me/stars` -> `{messageIds:string[]}` complete actor-private list (max 500).
- `GET /api/stars?before=&limit=50` -> `{messages,nextCursor}` actor-private saved-message list, include room summary, newest-first. Authorize every referenced room.
- `POST /api/rooms/:id/voice?uploadId=UUID&durationMs=NUMBER` with raw audio bytes and audio Content-Type -> 201 `{voice}`. Auth before body parsing. Allowed audio/webm, audio/ogg, audio/mp4, audio/wav (ignore codec parameters). Bound 5 MiB and metadata duration 1–120000ms; reject empty/invalid signatures; unique room/sender/uploadId retry key. Store bytes in Mongo (5 MiB under BSON cap), no public static audio folder. Unattached uploads expire after 24h, attached uploads remain durable.
- `GET /api/voice/:id` -> authenticated audio bytes with correct MIME/nosniff, current room access enforced. No token in URL; client fetches Blob with Bearer then plays local Object URL.

## Socket contract
Handshake `auth:{token}`. Each socket joins private `user:<id>` automatically and at most one active `chat:<roomId>`. All incoming events authenticate the current token (handles revocation/expiry). Never trust sender IDs, times, roles or seenBy from clients.
- Existing room:join/leave, typing:set remain; require access for join, both access and active membership for sends/interactions. Serialized per-socket queue remains.
- `message:send {roomId,clientMessageId,type?:'text'|'poll'|'voice',text?:string,replyToId?:string,poll?:{question,options:string[]},voiceId?:string}` -> `{message}` ack after durable save. Text 1–2000, poll question 1–200/options 2–6 distinct nonempty strings max80 each, voice upload belongs to actor and same room and cannot be attached twice. Reply points to an existing message in the same room; snapshot derived by server. Idempotent sender+clientMessageId includes type/text/reply/poll options/voice in conflict comparison.
- `message:created {message}` goes ONLY to current chat room occupants (preserve original room isolation).
- `message:updated {message}` for reaction/vote/pin changes goes only to that chat room. Client merges by canonical id, preserving all fields.
- `room:activity {roomId,lastMessage:{id,senderId,text,type,createdAt}}` goes globally for public rooms, to the two user channels for private rooms. Lets other conversations' unread counts refresh. Do not emit private payloads globally.
- `room:created {room}` and `room:updated {room}` notify public room creation/edits. These payloads may contain viewer-independent metadata only: client refetches GET /rooms for canManage/unread/direct display name. Direct creation emits `rooms:refresh {}` only to participants.
- `read:updated {roomId,user,lastReadMessageId,readAt}` to room occupants plus reading user's channel; other direct participant gets it even if not joined. Public markers need only active room plus actor's channel.
- `stars:changed {messageId,starred}` ONLY actor's user channel, keeps their tabs consistent.
- Existing presence:changed `{members}` and typing:changed remain; don't expose credential fields.

## Frontend shared interfaces and file ownership
App-shell implementer owns main.jsx/api.js/use-chat.js/chat-state.js/ui.jsx/workspace.jsx/styles.css/vite.config.js and app-shell new files. Message implementer owns conversation.jsx plus new message-features/voice files and message-features.css. Preserve exported Avatar and InlineError from ui.jsx.

`Conversation({room,chat,draft,changeDraft,token,user})` remains the workspace's single conversation component. It owns a compact toolbar for Search/Pins/Starred, message actions, reply preview, poll composer and voice recorder/playback. Workspace owns account controls, direct-chat picker, editable room settings/admin picker and member roster. Message-specific CSS is imported by conversation.jsx, not written into shared styles.css.

api.js exports:
- `request(path,{token,body,signal,method}={})`: path excludes /api, default GET if no body / POST if body; explicit PATCH/PUT supported.
- `requestAudio(path,{token,signal})` -> Blob, path may be canonical `/api/voice/:id` or strip /api consistently; agree path supports leading /api without doubling.
- `uploadVoice(roomId,{blob,durationMs,uploadId},{token,signal})` -> `{voice}`.
- Existing token/local storage helpers retained, compare-and-clear protection retained.

`useChat(session,onExpired)` returns existing state plus `starredIds:string[]` and `user:session.user`. Its controls.current includes old selection/retry/history methods plus:
- `send(roomId,input)` returns boolean accepted; input string backward-compatible or `{type,text,replyToId,poll,voiceId,voice,replyTo}`. Generate UUID, retain full local payload for retries. Only validated send fields go to server. Rich local voice/reply metadata allows optimistic display.
- `react(messageId,emoji,active)`, `vote(messageId,optionId)`, `setPinned(messageId,pinned)`, `setStarred(messageId,starred)` async; canonical replies update reducer; stars update personal list. Throw useful errors for UI to show.
- `setReadPosition(roomId,messageId)`: Feed reports last visible canonical message after layout/scroll. Hook sends debounced monotonic read markers only if document visible AND focused AND room currently joined; focus/visibility listeners retry latest candidate. Never mark hidden/background room messages seen. Handle read:updated by updating seenBy without replacing text and refresh authoritative room unread counts.
- `createDirect(userId)`, `updateRoom(roomId,{name,description})`, `setRoomAdmin(roomId,userId,admin)` async returns room; refetch authoritative room list; direct selects room.
- `refreshRooms` handles activity bursts with bounded debounce; reconnect refetches rooms, stars and current history. Room begin still resets canonical page/outbox preserved; no splice of cached gaps.

Message UX: action buttons keyboard/touch accessible; search and special-message panels have explicit close/loading/error/empty states. Search scoped to current room. Pins shared, stars personal clearly labeled. Polls show option counts + user's choice and support changed votes. Reply quote in composer can be cancelled. Voice uses MediaRecorder with MIME feature detection; record <=120s, preview before send, cancel; stop every track on cancel/unmount/room change and late permission resolution; explain permission/unavailable/oversize failures. Voice playback fetches authenticated blob lazily, revokes object URLs, handles network errors. Don't require mic permission until Record click.

## Persistence and verification
Backfill legacy room type/public metadata safely; retain existing IDs, token hashes and messages. Drop/recreate obsolete unique tokenHash index as needed only after migration into sessions, never drop collections/data. Unique sparse/partial username index excludes guests. Use isolated test DBs, never the live relay_chat DB for tests. Tests include legacy upgrade, session logout/revocation, DM privacy for *every* transport route, owner/admin authority, unread/seen monotonicity, reply same-room check, search escaping, reaction/vote idempotency, star privacy, pins, voice validation and private download, original tests retained/adapted to new DTO fields. No new external libraries required. Node async scrypt, crypto, Mongo Binary/raw Express suffice.

Staging preview API 4110 / Vite 5188 through .env `PORT` and `VITE_DEV_PORT`; defaults stay 4100/5178 for promoted app. Mongo preview database relay_upgrade_preview; tests random relay_test_*. Run npm test, npm run build, browser functional checks and fresh security/code review before promotion. Do not promise public hosting, password recovery, end-to-end encryption, multi-node consistency or full missed-event replay.

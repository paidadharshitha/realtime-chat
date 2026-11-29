# Relay — real-time conversations

A local chat application built with **React, Node.js, Socket.IO, and MongoDB**. Join public rooms as a guest, or create an account for personal chats and room administration. The interface uses ice-blue navigation with cobalt actions.

## Run locally

Requirements: Node.js **22.12+**, npm, and a running MongoDB server.

```bash
git clone https://github.com/paidadharshitha/realtime-chat.git
cd realtime-chat
npm install
cp .env.example .env
npm run dev
```

Open **http://localhost:5178**. The API runs on **http://127.0.0.1:4100**; MongoDB stores data in `relay_chat`. Keep an existing `.env` when upgrading. To try two people, use separate browsers or a normal and private window. Tabs sharing an origin share the saved session. Both people must connect to the same server; localhost works only on the computer running Relay.

Optional local MongoDB, when port 27017 is free: `docker compose up -d`. Alternatively set `MONGODB_URI` to an existing instance. Keep credentials out of source control.

## Features

| Feature | Behavior |
| --- | --- |
| Accounts | Username/password login. A signed-in guest can register while preserving their identity and messages. |
| Personal chats | Select another registered account. Only the pair can access that conversation and its audio. |
| Public rooms | Select account members when creating a room. Owners/admins edit details and manage members; only owners manage admins. Rooms remain public. |
| Unread and seen | Badges count others' unread messages. Seen follows messages visible in a focused conversation. |
| Delete for everyone | Your own messages disappear for everyone, including saved/search results and quoted content, with no deleted-message placeholder. |
| Search and replies | Search text in the current room and quote a specific message. |
| Pins and stars | Pins are shared per room; stars are private saved messages. |
| Reactions and polls | Add/remove emoji; create 2–6-option polls with one changeable vote per person. |
| Voice | Explicit Record action requests mic access. Preview, cancel or send; maximum two minutes and 5 MiB. |
| Presence and history | Online/offline, last seen, typing, timestamps, older history, room drafts and failed-send retry. |

Enter sends text; Shift+Enter adds a line break. Search sits on the left of the conversation toolbar; Pins and Starred sit on the right. Smaller screens provide rooms and people drawers. General has a pencil edit action: any authenticated guest/account can edit its shared name and description. Other ownerless legacy rooms retain read-only settings. Create a room from an account to manage its members and admins.

Voice recording requires browser support and a secure context (HTTPS or localhost). Playback fetches authenticated audio. See [MDN's recording guide](https://developer.mozilla.org/en-US/docs/Web/API/MediaStream_Recording_API/Using_the_MediaStream_Recording_API).

## Structure and checks

```text
client/                  React UI, socket lifecycle and state/media tests
server/src/api/          Express routes
server/src/sockets/      Socket.IO event handlers
server/src/services/     Authentication, validation and chat rules
server/src/db/           MongoDB collections, indexes and migration
server/test/             Isolated real-MongoDB integration tests
docs/upgrade-contract.md Base API/socket and feature contract
docs/refinements-contract.md Deletion and room membership additions
docs/verification.md     Checks performed and verification limits
```

```bash
npm test
npm run build
npm start
```

After building, **http://127.0.0.1:4100** serves both the app and API. Development proxies `/api` and `/socket.io` through Vite. `CLIENT_ORIGIN` sets allowed frontend origins; `VITE_DEV_PORT` optionally changes port 5178. Server tests create and clean only random `relay_test_*` databases. Back up MongoDB before upgrading an installation.

## Authentication and deployment boundaries

Passwords use salted asynchronous scrypt. Session tokens are stored hashed, expire, and are revoked on logout. Use HTTPS on a deployed host. Account names are self-chosen; there is no email verification, password recovery, end-to-end encryption or moderation system. Public-room history is available to authenticated guests and accounts. Private-room authorization applies across HTTP, sockets, search, interactions and audio. Public-room member lists are informational: adding someone does not make the room private or grant admin permissions.

MongoDB persists messages before acknowledgement/broadcast. A unique sender/client-message-ID index prevents duplicate retries and rejects conflicting payloads. Stored and seen are separate states. Socket.IO orders events but defaults to at-most-once arrival; clients rejoin and reload history on reconnect. This app does not promise complete missed-event replay or exactly-once delivery. See [Socket.IO delivery guarantees](https://socket.io/docs/v4/delivery-guarantees/).

The server runs as **one Node process**. Presence, rate limits and local coordination are process-local. Multiple nodes require a [shared Socket.IO adapter](https://socket.io/docs/v4/adapter/), distributed presence/rate limits and mutation coordination, plus [sticky sessions when polling is enabled](https://socket.io/docs/v4/using-multiple-nodes/). Retain MongoDB uniqueness constraints and suitable backups/replica-set durability. An outbox and forward sync are needed to close commit-to-broadcast crash gaps. Production load testing is outside local verification.

This source is a local application, not a public deployment. A persistent Node host and MongoDB are required; a static-only host or Sites Worker alone cannot run this full stack.

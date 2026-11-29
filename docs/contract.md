# Relay transport and domain contract

The base contract is [Accounts and collaboration](upgrade-contract.md). The newer [message deletion and room-membership contract](refinements-contract.md) overrides it for deletion, General editing, member selection and layout. Together they specify DTOs, authentication, room roles, HTTP/socket operations and validation limits.

REST uses `/api` with `Authorization: Bearer <token>`. Errors are `{error:{code,message}}`. Socket.IO handshakes use `auth:{token}`; acknowledgements are `{ok:true,data}` or `{ok:false,error:{code,message}}`.

The server derives identity, timestamps, roles and reply snapshots. Shared service authorization covers both transports. Each socket has at most one active conversation; user channels carry only that user's updates. Direct-chat payloads and media never broadcast globally.

MongoDB persists messages before acknowledgement/broadcast. Sender plus clientMessageId is unique; conflicting retries are rejected. Forward-only read markers are separate from send acknowledgements. Pins are shared; stars belong to the actor.

See [README](../README.md) for deployment and delivery limits and [verification](verification.md) for checks actually performed.

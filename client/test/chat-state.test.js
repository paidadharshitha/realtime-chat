import assert from 'node:assert/strict'
import test from 'node:test'
import { chatReducer, initialChat } from '../src/chat-state.js'

const guest = { id: 'guest', displayName: 'Sam' }
const visitor = { id: 'visitor', displayName: 'Alex' }
const general = { roomId: 'general', generation: 1 }

function message(id, minute, fields = {}) {
  return {
    id,
    roomId: 'general',
    clientMessageId: `client-${id}`,
    sender: guest,
    text: `Message ${id}`,
    createdAt: `2026-11-29T11:${minute}:00.000Z`,
    ...fields,
  }
}

function reduce(...actions) {
  return actions.reduce(chatReducer, initialChat)
}

test('fresh history keeps a live message received before the history response', () => {
  const a = message('a', '01')
  const b = message('b', '02')
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'message:received', message: b },
    { type: 'history:loaded', scope: general, messages: [a], nextCursor: 'older' },
    { type: 'message:received', message: b },
  )
  assert.deepEqual(state.messages, [a, b])
  assert.equal(state.nextCursor, 'older')
})

test('loading older history prepends messages without replacing newer messages', () => {
  const a = message('a', '01')
  const b = message('b', '02')
  const c = message('c', '03')
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'history:loaded', scope: general, messages: [b], nextCursor: 'older' },
    { type: 'message:received', message: c },
    { type: 'history:loaded', scope: general, messages: [a, b], nextCursor: null },
  )
  assert.deepEqual(state.messages, [a, b, c])
  assert.equal(state.nextCursor, null)
})

test('old requests and events cannot replace the selected conversation', () => {
  const random = { roomId: 'random', generation: 2 }
  const generalMessage = message('a', '01')
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'room:begin', scope: random },
    { type: 'room:joined', scope: general },
    { type: 'history:loaded', scope: general, messages: [generalMessage], nextCursor: 'old' },
    { type: 'message:received', message: generalMessage },
  )
  assert.equal(state.roomId, 'random')
  assert.equal(state.joined, false)
  assert.deepEqual(state.messages, [])
  assert.equal(state.nextCursor, null)
})

test('reconnecting requires a fresh join even when returning to the same room', () => {
  const reconnect = { ...general, generation: 2 }
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'room:joined', scope: general },
    { type: 'room:begin', scope: reconnect },
    { type: 'room:joined', scope: general },
  )
  assert.equal(state.joined, false)
  assert.equal(chatReducer(state, { type: 'room:joined', scope: reconnect }).joined, true)
})

test('a committed message reconciles an uncertain send without duplicating its content', () => {
  const pending = { ...message('pending', '03'), clientMessageId: 'stable-id' }
  const canonical = message('saved', '04', { clientMessageId: 'stable-id', text: pending.text })
  const otherGuest = message('other', '04', { clientMessageId: 'stable-id', sender: visitor })
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'outbox:sending', message: pending },
    { type: 'outbox:failed', clientMessageId: pending.clientMessageId, error: 'Lost confirmation' },
    { type: 'message:received', message: otherGuest },
  )
  assert.equal(state.outbox.length, 1)
  assert.equal(state.outbox[0].clientMessageId, 'stable-id')
  assert.equal(state.outbox[0].status, 'failed')
  const committed = [
    { type: 'outbox:sending', message: state.outbox[0] },
    { type: 'message:received', message: canonical },
    { type: 'message:received', message: canonical },
    { type: 'outbox:failed', clientMessageId: pending.clientMessageId, error: 'Ack timeout' },
  ].reduce(chatReducer, state)
  assert.deepEqual(committed.outbox, [])
  assert.deepEqual(committed.messages, [otherGuest, canonical])
})

test('a fresh reconnect page never splices across a gap in the cached transcript', () => {
  const suspended = { ...general, generation: 2 }
  const reconnect = { ...general, generation: 3 }
  const cached = message('cached', '01')
  const newestPage = Array.from({ length: 50 }, (_, index) => message(
    `page-${String(index).padStart(2, '0')}`,
    '01',
    { createdAt: new Date(Date.UTC(2026, 10, 29, 13, 0, index)).toISOString() },
  ))
  const live = message('live', '05', { createdAt: '2026-11-29T13:01:00.000Z' })
  const offline = reduce(
    { type: 'room:begin', scope: general },
    { type: 'room:joined', scope: general },
    { type: 'history:loaded', scope: general, messages: [cached], nextCursor: 'old-page' },
    { type: 'room:suspend', scope: suspended },
  )
  assert.deepEqual(offline.messages, [cached])
  assert.equal(offline.joined, false)
  assert.equal(offline.nextCursor, null)
  const current = [
    { type: 'room:begin', scope: reconnect },
    { type: 'room:joined', scope: reconnect },
    { type: 'message:received', message: live },
    { type: 'history:loaded', scope: reconnect, messages: newestPage, nextCursor: 'fresh-page' },
  ].reduce(chatReducer, offline)
  assert.deepEqual(current.messages, [...newestPage, live])
  assert.equal(current.nextCursor, 'fresh-page')
})

test('canonical interaction updates survive a history request already in flight', () => {
  const original = message('a', '01', { reactions: [], pinned: false })
  const updated = { ...original, reactions: [{ emoji: '👍', userIds: [visitor.id] }], pinned: true }
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'history:start', scope: general, older: false },
    { type: 'message:updated', scope: general, message: updated },
    { type: 'history:loaded', scope: general, messages: [original], nextCursor: null },
    { type: 'message:received', message: original },
  )
  assert.deepEqual(state.messages, [updated])
})

test('an update to older history cannot insert a gap into the current transcript', () => {
  const latest = message('b', '02')
  const old = message('a', '01', { pinned: true })
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'history:loaded', scope: general, messages: [latest], nextCursor: 'older' },
    { type: 'message:updated', scope: general, message: old },
  )
  assert.deepEqual(state.messages, [latest])
  assert.equal(state.nextCursor, 'older')
})

test('read markers survive stale message snapshots and distinguish authors, future messages and rooms', () => {
  const a = message('a', '01', { seenBy: [] })
  const b = message('b', '02', { sender: visitor, seenBy: [] })
  const c = message('c', '03', { seenBy: [] })
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'read:updated', roomId: 'general', user: visitor, lastReadMessageId: 'b' },
    { type: 'read:updated', roomId: 'general', user: visitor, lastReadMessageId: 'a' },
    { type: 'read:updated', roomId: 'random', user: guest, lastReadMessageId: 'z' },
    { type: 'history:loaded', scope: general, messages: [a, b, c], nextCursor: null },
    { type: 'message:updated', scope: general, message: { ...a, pinned: true } },
  )
  assert.deepEqual(state.messages, [{ ...a, pinned: true, seenBy: [visitor] }, b, c])
})

test('an older room request cannot restore an inaccessible room or revert unread counts', async () => {
  const { roomCatalogReducer, initialRoomCatalog } = await import('../src/chat-state.js')
  const publicRoom = { id: 'general', name: 'General', unreadCount: 0 }
  const privateRoom = { id: 'old-direct', name: 'Sam', unreadCount: 4 }
  const state = [
    { type: 'rooms:requested', revision: 1 },
    { type: 'rooms:loaded', revision: 1, rooms: [publicRoom, privateRoom] },
    { type: 'rooms:requested', revision: 2 },
    { type: 'rooms:requested', revision: 3 },
    { type: 'rooms:loaded', revision: 3, rooms: [{ ...publicRoom, unreadCount: 5 }] },
    { type: 'rooms:loaded', revision: 2, rooms: [publicRoom, privateRoom] },
  ].reduce(roomCatalogReducer, initialRoomCatalog)
  assert.deepEqual(state.rooms, [{ ...publicRoom, unreadCount: 5 }])
})

test('a voice retry keeps its upload and reply IDs without transmitting local display data', async () => {
  const { createPendingMessage, messagePayload } = await import('../src/chat-state.js')
  const replyTo = { id: 'old', sender: visitor, text: 'Go ahead', type: 'text' }
  const voice = { id: 'audio', mimeType: 'audio/webm', durationMs: 2300, url: '/api/voice/audio' }
  const pending = createPendingMessage('general', 'attempt', guest, {
    type: 'voice', replyToId: 'old', replyTo, voiceId: 'audio', voice,
  }, '2026-11-29T11:05:00.000Z')
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'outbox:sending', message: pending },
    { type: 'outbox:failed', clientMessageId: 'attempt', error: 'Lost confirmation' },
    { type: 'room:begin', scope: { roomId: 'random', generation: 2 } },
  )
  const retry = state.outbox[0]
  assert.equal(retry.status, 'failed')
  assert.deepEqual(retry.replyTo, replyTo)
  assert.deepEqual(retry.voice, voice)
  assert.deepEqual(messagePayload(retry), {
    roomId: 'general', clientMessageId: 'attempt', type: 'voice', text: '', replyToId: 'old', voiceId: 'audio',
  })
})

test('read reports require a focused visible document, an active room and a forward marker', async () => {
  const { canReportReadPosition } = await import('../src/chat-state.js')
  const candidate = { roomId: 'general', messageId: '000000000000000000000002' }
  const base = {
    candidate,
    joinedRoomId: 'general',
    lastReadMessageId: '000000000000000000000001',
    visibilityState: 'visible',
    focused: true,
  }
  assert.equal(canReportReadPosition(base), true)
  assert.equal(canReportReadPosition({ ...base, focused: false }), false)
  assert.equal(canReportReadPosition({ ...base, visibilityState: 'hidden' }), false)
  assert.equal(canReportReadPosition({ ...base, joinedRoomId: 'random' }), false)
  assert.equal(canReportReadPosition({ ...base, lastReadMessageId: candidate.messageId }), false)
  assert.equal(canReportReadPosition({
    ...base, candidate: { ...candidate, messageId: 'pending:1234' },
  }), false)
})

test('an optimistic poll accepts distinct option text that varies by case', async () => {
  const { createPendingMessage } = await import('../src/chat-state.js')
  const poll = { question: 'Which label?', options: ['Yes', 'yes'] }
  const pending = createPendingMessage('general', 'attempt', guest,
    { type: 'poll', poll }, '2026-11-29T11:05:00.000Z')
  assert.deepEqual(pending?.payload.poll, poll)
  assert.deepEqual(pending?.poll.options.map(({ text }) => text), ['Yes', 'yes'])
})

test('a dialog blocks a scheduled read even when the document remains visible and focused', async () => {
  const { canReportReadPosition } = await import('../src/chat-state.js')
  const report = {
    candidate: { roomId: 'general', messageId: '000000000000000000000002' },
    joinedRoomId: 'general',
    visibilityState: 'visible',
    focused: true,
  }
  assert.equal(canReportReadPosition({ ...report, readEnabled: false }), false)
  assert.equal(canReportReadPosition({ ...report, readEnabled: true }), true)
})

test('updates for unloaded messages reach room panels without adding transcript rows', () => {
  const older = message('a', '01', { pinned: true })
  const latest = message('z', '02', { pinned: false })
  const start = reduce(
    { type: 'room:begin', scope: general },
    { type: 'history:loaded', scope: general, messages: [latest], nextCursor: 'older' },
    { type: 'message:updated', scope: general, message: older },
  )
  const unpinned = { ...older, pinned: false, reactions: [{ emoji: '👍', userIds: [visitor.id] }] }
  const updated = chatReducer(start, { type: 'message:updated', scope: general, message: unpinned })
  assert.deepEqual(updated.messages, [latest])
  assert.deepEqual(updated.latestMessageUpdates?.get(older.id), unpinned)
  assert.equal(updated.pinRevision, start.pinRevision + 1)

  const reaction = { ...unpinned, reactions: [] }
  const reacted = chatReducer(updated, { type: 'message:updated', scope: general, message: reaction })
  assert.deepEqual(reacted.latestMessageUpdates?.get(older.id), reaction)
  assert.equal(reacted.pinRevision, updated.pinRevision)

  const switched = chatReducer(reacted, { type: 'room:begin', scope: { roomId: 'random', generation: 2 } })
  assert.equal(switched.latestMessageUpdates.size, 0)
})

test('personal room identity comes from the other account even when display names match', async () => {
  const { directParticipant } = await import('../src/chat-state.js')
  const alex = { id: 'one', displayName: 'Alex', username: 'alex_one' }
  const otherAlex = { id: 'two', displayName: 'Alex', username: 'alex_two' }
  const room = { type: 'direct', name: 'Alex', participants: [otherAlex, alex] }
  assert.equal(directParticipant(room, alex.id)?.username, 'alex_two')
  assert.equal(directParticipant(room, otherAlex.id)?.username, 'alex_one')
  assert.equal(directParticipant({ type: 'public', name: 'Alex' }, alex.id), null)
})

test('panel rows retain fetched and cached readers and apply newer markers only in their room', async () => {
  const { mergePanelMessage } = await import('../src/chat-state.js')
  const cachedReader = { id: 'cached', displayName: 'Maya' }
  const sharedReader = { id: 'shared', displayName: 'Ada' }
  const realtimeReader = { id: 'realtime', displayName: 'Pat' }
  const earlierReader = { id: 'earlier', displayName: 'Jo' }
  const fetched = message('b', '02', { pinned: true, seenBy: [visitor, sharedReader] })
  const cached = { ...fetched, pinned: false, seenBy: [sharedReader, cachedReader] }
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'message:updated', scope: general, message: cached },
    { type: 'read:updated', roomId: general.roomId, user: realtimeReader, lastReadMessageId: 'c' },
    { type: 'read:updated', roomId: general.roomId, user: earlierReader, lastReadMessageId: 'a' },
    { type: 'read:updated', roomId: general.roomId, user: guest, lastReadMessageId: 'c' },
  )
  const merged = mergePanelMessage(fetched, state.latestMessageUpdates.get(fetched.id), state)
  assert.deepEqual(merged.seenBy, [visitor, sharedReader, cachedReader, realtimeReader])
  assert.equal(merged.pinned, false)
  assert.deepEqual(mergePanelMessage({ ...fetched, roomId: 'random' }, undefined, state).seenBy, [visitor, sharedReader])
})

function deleted(message) {
  return {
    type: 'message:deleted',
    roomId: message.roomId,
    messageId: message.id,
    clientMessageId: message.clientMessageId,
    senderId: message.sender.id,
  }
}

test('a deletion removes transcript content and quotes before stale history or interactions can restore them', () => {
  const original = message('original', '01', { pinned: true })
  const reply = message('reply', '02', { replyTo: { id: original.id, text: original.text, sender: guest } })
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'message:received', message: original },
    { type: 'message:received', message: reply },
    { type: 'history:start', scope: general, older: true },
    { type: 'message:updated', message: original },
    { type: 'message:updated', message: reply },
    deleted(original),
  )
  const kept = { ...reply, replyTo: null }
  assert.deepEqual(state.messages, [kept])
  assert.deepEqual([...state.historyUpdates.values()], [kept])
  assert.deepEqual([...state.latestMessageUpdates.values()], [kept])
  const late = [
    { type: 'message:received', message: original },
    { type: 'message:updated', message: original },
    { type: 'message:updated', message: reply },
    { type: 'history:loaded', scope: general, messages: [original, reply], nextCursor: 'older' },
  ].reduce(chatReducer, state)
  assert.deepEqual(late.messages, [kept])
  assert.deepEqual([...late.latestMessageUpdates.values()], [kept])
  assert.equal(late.nextCursor, 'older')
})

test('a nonselected-room deletion survives room changes and suppresses stale global star updates', () => {
  const original = message('original', '01', { roomId: 'other-room' })
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'stars:loaded', messageIds: ['original', 'kept'], changes: new Map() },
    deleted(original),
    { type: 'room:begin', scope: { roomId: 'other-room', generation: 2 } },
    { type: 'stars:loaded', messageIds: ['original', 'kept'], changes: new Map([['original', true], ['recent', true]]) },
    { type: 'stars:changed', messageId: 'original', starred: true },
    { type: 'message:received', message: original },
  )
  assert.deepEqual(state.starredIds, ['kept', 'recent'])
  assert.deepEqual(state.messages, [])
  assert.deepEqual([...state.deletedMessages.values()], [{
    roomId: 'other-room', messageId: 'original', clientMessageId: 'client-original', senderId: guest.id,
  }])
})

test('deleting a committed attempt clears its outbox row and hides other retries’ quotes while preserving their delivery IDs', async () => {
  const { createPendingMessage, messagePayload } = await import('../src/chat-state.js')
  const original = message('original', '01')
  const pending = createPendingMessage('general', original.clientMessageId, guest, original.text, original.createdAt)
  const retry = createPendingMessage('general', 'reply-attempt', guest, {
    text: 'Keep the reply', replyToId: original.id, replyTo: original,
  }, original.createdAt)
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'outbox:sending', message: pending },
    { type: 'outbox:sending', message: retry },
    deleted({ ...original, sender: visitor }),
    { type: 'outbox:failed', clientMessageId: pending.clientMessageId, error: 'Lost confirmation' },
  )
  assert.equal(state.outbox.length, 2)
  const final = [
    deleted(original),
    { type: 'outbox:sending', message: pending },
    { type: 'outbox:failed', clientMessageId: pending.clientMessageId, error: 'Lost confirmation' },
    { type: 'message:received', message: original },
  ].reduce(chatReducer, reduce(
    { type: 'room:begin', scope: general },
    { type: 'outbox:sending', message: pending },
    { type: 'outbox:sending', message: retry },
  ))
  assert.deepEqual(final.messages, [])
  assert.equal(final.outbox.length, 1)
  assert.equal(final.outbox[0].replyTo, null)
  assert.deepEqual(messagePayload(final.outbox[0]), {
    roomId: 'general', clientMessageId: 'reply-attempt', type: 'text', text: 'Keep the reply', replyToId: original.id,
  })
})

test('a retry rejected as already deleted discards its failed outbox entry', () => {
  const original = message('original', '01')
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'outbox:sending', message: original },
    { type: 'outbox:failed', clientMessageId: original.clientMessageId, error: 'Lost confirmation' },
    { type: 'outbox:discarded', clientMessageId: original.clientMessageId },
  )
  assert.deepEqual(state.outbox, [])
})

test('a room membership mutation prevents an older catalog snapshot from replacing its members', async () => {
  const { roomCatalogReducer, initialRoomCatalog } = await import('../src/chat-state.js')
  const room = { id: 'general', name: 'Project', members: [guest], memberIds: [guest.id] }
  const changed = { ...room, members: [guest, visitor], memberIds: [guest.id, visitor.id] }
  const state = [
    { type: 'rooms:requested', revision: 1 },
    { type: 'rooms:upserted', revision: 2, startedAt: 1, room: changed },
    { type: 'rooms:loaded', revision: 1, rooms: [room] },
  ].reduce(roomCatalogReducer, initialRoomCatalog)
  assert.deepEqual(state.rooms, [changed])
})

test('a suspended room clears cached outbox quotes while retaining each retry’s original reply ID', async () => {
  const { createPendingMessage, messagePayload } = await import('../src/chat-state.js')
  const original = message('original', '01')
  const pending = createPendingMessage('general', 'reply-attempt', guest, {
    text: 'Keep the reply', replyToId: original.id, replyTo: original,
  }, original.createdAt)
  const state = reduce(
    { type: 'room:begin', scope: general },
    { type: 'outbox:sending', message: pending },
    { type: 'outbox:failed', clientMessageId: pending.clientMessageId, error: 'Lost confirmation' },
    { type: 'room:suspend', scope: { ...general, generation: 2 } },
    { type: 'room:begin', scope: { ...general, generation: 3 } },
  )
  assert.equal(state.outbox[0].status, 'failed')
  assert.equal(state.outbox[0].text, 'Keep the reply')
  assert.equal(state.outbox[0].replyTo, null)
  assert.equal(messagePayload(state.outbox[0]).replyToId, original.id)
})

test('a new session clears deletion knowledge, outbox and stars while a session restart preserves them', () => {
  const original = message('original', '01')
  const sameSession = reduce(
    { type: 'session:begin', token: 'a' },
    { type: 'room:begin', scope: general },
    { type: 'outbox:sending', message: message('pending', '02') },
    { type: 'stars:changed', messageId: 'kept', starred: true },
    deleted(original),
    { type: 'session:begin', token: 'a' },
  )
  assert.equal(sameSession.deletedMessages.has(original.id), true)
  assert.equal(sameSession.outbox.length, 1)
  assert.deepEqual(sameSession.starredIds, ['kept'])
  const newSession = chatReducer(sameSession, { type: 'session:begin', token: 'b' })
  assert.equal(newSession.deletedMessages.size, 0)
  assert.deepEqual(newSession.outbox, [])
  assert.deepEqual(newSession.starredIds, [])
})

test('room rejoin clears an attempt deleted during disconnection and retains one that never committed', async () => {
  const { joinWithPendingMessages } = await import('../src/use-chat.js')
  const committed = message('committed', '01', { clientMessageId: '00000000-0000-4000-8000-000000000001' })
  const unsent = message('unsent', '02', { clientMessageId: '00000000-0000-4000-8000-000000000002' })
  const otherRoom = message('other', '03', { roomId: 'other-room', clientMessageId: '00000000-0000-4000-8000-000000000003' })
  const scope = { ...general, generation: 3 }
  let state = reduce(
    { type: 'room:begin', scope: general },
    ...[committed, unsent, otherRoom].flatMap((pending) => [
      { type: 'outbox:sending', message: pending },
      { type: 'outbox:failed', clientMessageId: pending.clientMessageId, error: 'No acknowledgement' },
    ]),
    { type: 'room:suspend', scope: { ...general, generation: 2 } },
    { type: 'room:begin', scope },
  )
  const { type, ...deletion } = deleted(committed)
  const requestJoin = async (payload) => {
    assert.deepEqual(payload, {
      roomId: 'general', pendingClientMessageIds: [committed.clientMessageId, unsent.clientMessageId],
    })
    return { roomId: 'general', deletedMessages: [deletion] }
  }
  await joinWithPendingMessages({
    roomId: 'general', outbox: state.outbox, requestJoin, isCurrent: () => true,
    onDeleted: (entries) => { state = entries.reduce((current, entry) => chatReducer(current, { type, ...entry }), state) },
  })
  state = chatReducer(state, { type: 'room:joined', scope })
  assert.equal(state.joined, true)
  assert.deepEqual(state.outbox.map(({ clientMessageId }) => clientMessageId), [unsent.clientMessageId, otherRoom.clientMessageId])
  assert.deepEqual(state.deletedMessages.get(committed.id), deletion)
})

test('room rejoin checks at most 100 pending IDs at a time and stops when the selected room changes', async () => {
  const { joinWithPendingMessages } = await import('../src/use-chat.js')
  const outbox = Array.from({ length: 101 }, (_, i) => ({ roomId: 'general', clientMessageId: `${i}` }))
  const requests = []
  const requestJoin = async (payload) => {
    requests.push(payload.pendingClientMessageIds)
    return { roomId: 'general', deletedMessages: [] }
  }
  const args = { roomId: 'general', outbox, requestJoin, onDeleted: () => {} }
  await joinWithPendingMessages({ ...args, isCurrent: () => requests.length < 1 })
  assert.deepEqual(requests, [outbox.slice(0, 100).map(({ clientMessageId }) => clientMessageId)])
  requests.length = 0
  await joinWithPendingMessages({ ...args, isCurrent: () => true })
  assert.deepEqual(requests.map((batch) => batch.length), [100, 1])
  assert.deepEqual(requests[1], ['100'])
})

test('a delayed direct chat response cannot restore a room preview after a newer refresh', async () => {
  const { roomCatalogReducer, initialRoomCatalog } = await import('../src/chat-state.js')
  const old = { id: 'direct', name: 'Alex', unreadCount: 1, lastMessagePreview: 'Deleted text' }
  const fresh = { ...old, unreadCount: 0, lastMessagePreview: '' }
  const state = [
    { type: 'rooms:requested', revision: 1 },
    { type: 'rooms:loaded', revision: 1, rooms: [old] },
    { type: 'rooms:requested', revision: 2 },
    { type: 'rooms:loaded', revision: 2, rooms: [fresh] },
    { type: 'rooms:upserted', revision: 3, startedAt: 1, room: old },
  ].reduce(roomCatalogReducer, initialRoomCatalog)
  assert.deepEqual(state.rooms, [fresh])
})

test('account suggestion refresh keys change only when a registered account goes online or offline', async () => {
  const { accountPresenceKey } = await import('../src/chat-state.js')
  const offline = { id: 'one', username: 'first', online: false }
  const online = { id: 'two', username: 'second', online: true }
  const guestOnline = { id: 'guest', online: true, isGuest: true }
  assert.equal(accountPresenceKey([guestOnline, online, offline]), 'two')
  assert.equal(accountPresenceKey([offline, { ...online, lastSeen: 'new' }]), 'two')
  assert.equal(accountPresenceKey([online, { ...offline, online: true }]), 'one,two')
  assert.equal(accountPresenceKey([{ ...online, online: false }, offline]), '')
})

import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { inspect } from 'node:util'
import { Collection, MongoClient, ObjectId } from 'mongodb'
import { io } from 'socket.io-client'
import { createChatServer } from '../src/app.js'
import { migrateLegacyGuests } from '../src/db/mongo.js'

const mongoUri = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017'
const databaseName = `relay_test_${randomUUID().replaceAll('-', '')}`
const sockets = new Set()
const loggedErrors = []
const legacyToken = randomBytes(32).toString('base64url')
const legacyUserId = new ObjectId()
const logger = { error: (...args) => loggedErrors.push(args) }
let server
let mongo
let url

async function startServer() {
  server = await createChatServer({ mongoUri, databaseName, logger })
  const address = await server.listen(0, '127.0.0.1')
  url = `http://127.0.0.1:${address.port}`
}

before(async () => {
  mongo = await MongoClient.connect(mongoUri, { serverSelectionTimeoutMS: 3000 })
  const legacy = mongo.db(databaseName)
  const createdAt = new Date('2024-01-01T00:00:00Z')
  await legacy.collection('users').createIndex({ tokenHash: 1 }, { unique: true })
  await legacy.collection('users').insertOne({
    _id: legacyUserId, displayName: 'Legacy Guest',
    tokenHash: createHash('sha256').update(legacyToken).digest('hex'), lastSeen: createdAt,
  })
  await legacy.collection('rooms').createIndex({ nameKey: 1 }, { unique: true })
  await legacy.collection('rooms').insertMany([
    { _id: 'general', name: 'General', nameKey: 'general', description: 'Legacy room text', createdAt },
    { _id: 'introductions', name: 'Introductions', nameKey: 'introductions', description: 'Legacy room text', createdAt },
    { _id: 'random', name: 'Random', nameKey: 'random', description: 'Legacy room text', createdAt },
  ])
  await legacy.collection('messages').insertOne({
    _id: new ObjectId(), roomId: 'general', sender: { id: legacyUserId.toHexString(), displayName: 'Legacy Guest' },
    clientMessageId: randomUUID(), text: 'Legacy message', createdAt,
  })
  await startServer()
})

afterEach(() => {
  for (const socket of sockets) socket.disconnect()
  sockets.clear()
})

after(async () => {
  try {
    await server?.close()
  } finally {
    if (mongo) {
      try {
        await mongo.db(databaseName).dropDatabase()
      } finally {
        await mongo.close()
      }
    }
  }
})

async function request(path, { method = 'GET', token, body } = {}) {
  const headers = {}
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(`${url}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  })
  return { status: response.status, body: await response.json() }
}

async function guest(displayName) {
  const response = await request('/sessions', { method: 'POST', body: { displayName } })
  assert.equal(response.status, 201)
  return response.body
}

async function account(username, { token, displayName = username } = {}) {
  const response = await request('/auth/register', {
    method: 'POST', token, body: { username, displayName, password: 'relay password fixture' },
  })
  assert.equal(response.status, 201)
  return response.body
}

function event(socket, name, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off(name, receive)
      reject(new Error(`Timed out waiting for ${name}`))
    }, 4000)
    function receive(value) {
      if (!predicate(value)) return
      clearTimeout(timeout)
      socket.off(name, receive)
      resolve(value)
    }
    socket.on(name, receive)
  })
}

function socketFor(token) {
  const socket = io(url, { auth: { token }, autoConnect: false, reconnection: false, timeout: 4000 })
  sockets.add(socket)
  return socket
}

async function connect(token) {
  const socket = socketFor(token)
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('connect_error', reject)
    socket.connect()
  })
  return socket
}

const emit = (socket, name, payload) => socket.timeout(4000).emitWithAck(name, payload)
const join = (socket, roomId) => emit(socket, 'room:join', { roomId })
const message = (roomId, text) => ({ roomId, text, clientMessageId: randomUUID() })

test('authenticates issued tokens and protects HTTP and socket entry points', async () => {
  assert.deepEqual(await request('/health'), { status: 200, body: { status: 'ok' } })
  const first = await guest('  Sam  ')
  const second = await guest('Sam')
  assert.equal(first.user.displayName, 'Sam')
  assert.notEqual(first.user.id, second.user.id)
  assert.notEqual(first.token, second.token)
  assert.deepEqual(await request('/me', { token: first.token }), {
    status: 200,
    body: { user: first.user },
  })
  assert.equal((await request('/rooms')).body.error.code, 'UNAUTHORIZED')
  assert.equal((await request('/members', { token: randomUUID() })).status, 401)
  const socket = socketFor('invalid')
  const denied = event(socket, 'connect_error')
  socket.connect()
  assert.equal((await denied).data.code, 'UNAUTHORIZED')
  const storedUser = await mongo.db(databaseName).collection('users')
    .findOne({ _id: new ObjectId(first.user.id) })
  assert.ok(storedUser)
  assert.ok(!JSON.stringify(storedUser).includes(first.token))
})

test('creates public rooms once and broadcasts their creation', async () => {
  const { token } = await account('room_creator')
  const socket = await connect(token)
  const initial = await request('/rooms', { token })
  assert.deepEqual(initial.body.rooms.slice(0, 3).map(room => room.id), ['general', 'introductions', 'random'])
  const created = event(socket, 'room:created')
  const result = await request('/rooms', {
    method: 'POST', token, body: { name: '  Browser Lab  ', description: ' Practice ' },
  })
  assert.equal(result.status, 201)
  assert.equal(result.body.room.name, 'Browser Lab')
  assert.equal(result.body.room.description, 'Practice')
  const announcement = (await created).room
  assert.equal(announcement.id, result.body.room.id)
  assert.equal(announcement.canManage, undefined)
  assert.equal(announcement.unreadCount, undefined)
  const conflict = await request('/rooms', {
    method: 'POST', token, body: { name: 'browser lab' },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.error.code, 'CONFLICT')
})

test('persists messages before broadcasting them to the joined room only', async () => {
  const author = await guest('Author')
  const peer = await guest('Peer')
  const sender = await connect(author.token)
  const sameRoom = await connect(peer.token)
  const otherRoom = await connect(peer.token)
  assert.deepEqual(await join(sender, 'general'), { ok: true, data: { roomId: 'general' } })
  await join(sameRoom, 'general')
  await join(otherRoom, 'general')
  await join(otherRoom, 'random')

  const otherMessages = []
  otherRoom.on('message:created', payload => otherMessages.push(payload))
  const senderEvent = event(sender, 'message:created')
  const peerEvent = event(sameRoom, 'message:created')
  const payload = message('general', '  Hello Relay  ')
  const result = await emit(sender, 'message:send', {
    ...payload,
    sender: peer.user,
    createdAt: '2000-01-01T00:00:00.000Z',
  })
  assert.equal(result.ok, true)
  const saved = result.data.message
  assert.equal(saved.text, 'Hello Relay')
  assert.equal(saved.clientMessageId, payload.clientMessageId)
  assert.deepEqual(saved.sender, author.user)
  assert.equal(new Date(saved.createdAt).toISOString(), saved.createdAt)
  assert.notEqual(saved.createdAt, '2000-01-01T00:00:00.000Z')
  assert.deepEqual(await senderEvent, result.data)
  assert.deepEqual(await peerEvent, result.data)
  const history = await request('/rooms/general/messages', { token: peer.token })
  assert.ok(history.body.messages.some(entry => entry.id === saved.id))
  assert.deepEqual((await request('/rooms/random/messages', { token: peer.token })).body.messages, [])
  await join(sameRoom, 'random')
  const otherRoomEvent = event(otherRoom, 'message:created', ({ message }) => message.roomId === 'random')
  assert.equal((await emit(sameRoom, 'message:send', message('random', 'In Random'))).ok, true)
  assert.deepEqual(otherMessages, [await otherRoomEvent])
})

test('withholds broadcasts when MongoDB rejects a message write', async () => {
  const { token } = await guest('Write rejection')
  const sender = await connect(token)
  const observer = await connect((await guest('Write observer')).token)
  await Promise.all([join(sender, 'general'), join(observer, 'general')])
  const db = mongo.db(databaseName)
  const rejectedText = 'Visible only to the sender'
  await db.command({
    collMod: 'messages',
    validator: { $jsonSchema: { properties: { text: { pattern: '^A valid write$' } } } },
  })
  const received = []
  observer.on('message:created', ({ message }) => received.push(message.text))
  const logStart = loggedErrors.length
  try {
    const failure = await emit(sender, 'message:send', message('general', rejectedText))
    assert.deepEqual(failure, {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
    })
    const successful = event(observer, 'message:created', ({ message }) => message.text === 'A valid write')
    assert.equal((await emit(sender, 'message:send', message('general', 'A valid write'))).ok, true)
    await successful
    assert.deepEqual(received, ['A valid write'])
    assert.equal(await db.collection('messages').countDocuments({ text: rejectedText }), 0)
    assert.ok(loggedErrors.length > logStart, 'the write failure should be recorded')
    assert.ok(!inspect(loggedErrors.slice(logStart), { depth: null, showHidden: true }).includes(rejectedText),
      'server logs should omit client message content')
  } finally {
    await db.command({ collMod: 'messages', validator: {} })
  }
})

test('rejects malformed input and requires a matching active room', async () => {
  assert.equal((await request('/sessions', {
    method: 'POST', body: { displayName: ' ' },
  })).status, 400)
  const { token } = await guest('Validated')
  const socket = await connect(token)
  assert.equal((await join(socket, { $ne: null })).error.code, 'INVALID_INPUT')
  assert.equal((await join(socket, 'missing')).error.code, 'ROOM_NOT_FOUND')
  assert.equal((await emit(socket, 'message:send', message('random', 'Hello'))).error.code, 'NOT_JOINED')
  await join(socket, 'random')
  for (const payload of [
    { ...message('random', 'Hello'), clientMessageId: 'invalid' },
    message('random', '\n\t'),
    message('random', 'x'.repeat(2001)),
  ]) {
    assert.equal((await emit(socket, 'message:send', payload)).error.code, 'INVALID_INPUT')
  }
  assert.equal((await emit(socket, 'room:leave', { roomId: 'random' })).ok, true)
  assert.equal((await emit(socket, 'message:send', message('random', 'Hello'))).error.code, 'NOT_JOINED')
  for (const query of ['before=inval!d', 'limit=0', 'limit=5&limit=6']) {
    assert.equal((await request(`/rooms/random/messages?${query}`, { token })).status, 400)
  }
})

test('returns one canonical message for concurrent retries and rejects a conflicting payload', async () => {
  const { token } = await guest('Retry Sender')
  const first = await connect(token)
  const second = await connect(token)
  await Promise.all([join(first, 'introductions'), join(second, 'introductions')])
  const sent = []
  first.on('message:created', payload => sent.push(payload.message.id))
  const payload = message('introductions', 'Try again')
  const [original, retry] = await Promise.all([
    emit(first, 'message:send', payload),
    emit(second, 'message:send', payload),
  ])
  assert.equal(original.ok, true)
  assert.deepEqual(retry, original)
  const conflict = await emit(second, 'message:send', { ...payload, text: 'Changed' })
  assert.equal(conflict.error.code, 'CONFLICT')
  assert.deepEqual(sent, [original.data.message.id])
  const history = await request('/rooms/introductions/messages', { token })
  assert.deepEqual(history.body.messages.filter(entry => entry.clientMessageId === payload.clientMessageId),
    [original.data.message])
})

test('keeps a guest online across tabs until their last socket closes', async () => {
  const member = await guest('Two tabs')
  const observer = await connect((await guest('Observer')).token)
  const online = event(observer, 'presence:changed',
    ({ members }) => members.some(entry => entry.id === member.user.id && entry.online))
  const first = await connect(member.token)
  await online
  const second = await connect(member.token)
  await Promise.all([join(observer, 'general'), join(first, 'general')])
  const typingStarted = event(observer, 'typing:changed', payload => payload.isTyping)
  await emit(first, 'typing:set', { roomId: 'general', isTyping: true })
  await typingStarted
  const states = []
  observer.on('presence:changed', ({ members }) => {
    states.push(members.find(entry => entry.id === member.user.id)?.online)
  })
  const typingCleared = event(observer, 'typing:changed', payload => !payload.isTyping)
  first.disconnect()
  await typingCleared
  const roster = await request('/members', { token: member.token })
  assert.equal(roster.body.members.find(entry => entry.id === member.user.id).online, true)
  const offline = event(observer, 'presence:changed',
    ({ members }) => members.some(entry => entry.id === member.user.id && !entry.online))
  second.disconnect()
  const entry = (await offline).members.find(person => person.id === member.user.id)
  assert.deepEqual(states, [false])
  assert.equal(new Date(entry.lastSeen).toISOString(), entry.lastSeen)
})

test('clears typing in the old room when back-to-back joins switch rooms', async () => {
  const { token, user } = await guest('Typing')
  const sender = await connect(token)
  const observer = await connect((await guest('Typing observer')).token)
  await Promise.all([join(sender, 'general'), join(observer, 'general')])
  const typing = event(observer, 'typing:changed', payload => payload.isTyping)
  assert.equal((await emit(sender, 'typing:set', { roomId: 'general', isTyping: true })).ok, true)
  assert.deepEqual(await typing, { roomId: 'general', user, isTyping: true })
  const cleared = event(observer, 'typing:changed', payload => !payload.isTyping)
  const [first, second] = await Promise.all([join(sender, 'introductions'), join(sender, 'random')])
  assert.equal(first.data.roomId, 'introductions')
  assert.equal(second.data.roomId, 'random')
  assert.deepEqual(await cleared, { roomId: 'general', user, isTyping: false })
  assert.equal((await emit(sender, 'message:send', message('introductions', 'Wrong room'))).error.code, 'NOT_JOINED')
})

test('paginates tied timestamps in stable order and restores history and sessions after restart', async () => {
  const { token, user } = await account('durable')
  const socket = await connect(token)
  const { body: { room } } = await request('/rooms', {
    method: 'POST', token, body: { name: 'Pagination room' },
  })
  await join(socket, room.id)
  const saved = []
  for (const value of ['first', 'second', 'third', 'fourth', 'fifth']) {
    const response = await emit(socket, 'message:send', message(room.id, value))
    assert.equal(response.ok, true)
    saved.push(response.data.message)
  }

  await mongo.db(databaseName).collection('messages').updateMany(
    { _id: { $in: saved.map(entry => new ObjectId(entry.id)) } },
    { $set: { createdAt: new Date('2025-01-02T03:04:05Z') } },
  )
  await server.close()
  await startServer()
  assert.deepEqual((await request('/me', { token })).body, { user })
  const path = `/rooms/${room.id}/messages?limit=2`
  const latest = (await request(path, { token })).body
  assert.deepEqual(latest.messages.map(entry => entry.text), ['fourth', 'fifth'])
  const middle = (await request(`${path}&before=${encodeURIComponent(latest.nextCursor)}`, { token })).body
  assert.deepEqual(middle.messages.map(entry => entry.text), ['second', 'third'])
  const oldest = (await request(`${path}&before=${encodeURIComponent(middle.nextCursor)}`, { token })).body
  assert.deepEqual(oldest.messages.map(entry => entry.text), ['first'])
  assert.equal(oldest.nextCursor, null)
})

test('migrates a legacy credential and preserves message history through guest upgrade', async () => {
  await server.close()
  await startServer()
  const legacy = await request('/me', { token: legacyToken })
  assert.deepEqual(legacy.body.user, {
    id: legacyUserId.toHexString(), displayName: 'Legacy Guest', username: null, isGuest: true,
  })
  const socket = await connect(legacyToken)
  const revoked = event(socket, 'disconnect')
  const upgraded = await account('Legacy_User', { token: legacyToken, displayName: 'Legacy Guest' })
  assert.equal(upgraded.user.id, legacy.body.user.id)
  assert.equal(upgraded.user.username, 'legacy_user')
  assert.equal(upgraded.user.isGuest, false)
  await revoked
  assert.equal((await request('/me', { token: legacyToken })).status, 401)
  const history = await request('/rooms/general/search?q=Legacy%20message', { token: upgraded.token })
  assert.equal(history.body.messages[0].sender.id, upgraded.user.id)
  const login = await request('/auth/login', {
    method: 'POST', body: { username: 'LEGACY_USER', password: 'relay password fixture' },
  })
  assert.deepEqual(login.body.user, upgraded.user)
  assert.notEqual(login.body.token, upgraded.token)
  const currentSocket = await connect(upgraded.token)
  const secondSocket = await connect(login.body.token)
  await join(secondSocket, 'general')
  const loggedOut = event(secondSocket, 'disconnect')
  assert.equal((await request('/auth/logout', { method: 'POST', token: login.body.token })).status, 200)
  await loggedOut
  assert.equal((await request('/me', { token: login.body.token })).status, 401)
  assert.equal((await request('/me', { token: upgraded.token })).status, 200)
  assert.equal((await join(currentSocket, 'general')).ok, true)
  const legacyRoom = (await request('/rooms', { token: upgraded.token })).body.rooms.find(room => room.id === 'general')
  assert.equal(legacyRoom.ownerId, null)
  assert.equal(legacyRoom.description, 'Legacy room text')
})

test('rejects malformed registration tokens and protects access after session revocation', async () => {
  const denied = await request('/auth/register', {
    method: 'POST', token: 'malformed', body: { username: 'revoke', displayName: 'Revoke', password: 'longer password' },
  })
  assert.equal(denied.status, 401)
  const { token } = await account('revoke')
  const socket = await connect(token)
  await join(socket, 'general')
  await mongo.db(databaseName).collection('sessions').updateOne(
    { _id: createHash('sha256').update(token).digest('hex') }, { $set: { expiresAt: new Date(0) } },
  )
  assert.equal((await emit(socket, 'message:send', message('general', 'Must never save'))).error.code, 'UNAUTHORIZED')
  assert.equal((await request('/me', { token })).status, 401)
})

test('limits public room administration to owners and their designated account admins', async () => {
  const owner = await account('room_owner')
  const admin = await account('room_admin')
  const visitor = await guest('Guest room visitor')
  const roomInput = { name: 'Shared Workshop', description: 'First description' }
  assert.equal((await request('/rooms', { method: 'POST', token: visitor.token, body: roomInput })).status, 403)
  const { body: { room } } = await request('/rooms', { method: 'POST', token: owner.token, body: roomInput })
  assert.equal(room.isOwner, true)
  assert.equal(room.canManage, true)
  const edit = token => request(`/rooms/${room.id}`, { method: 'PATCH', token, body: { ...roomInput, name: 'Renamed Workshop' } })
  const setAdmin = (token, userId, value) => request(`/rooms/${room.id}/admins`, {
    method: 'PUT', token, body: { userId, admin: value },
  })
  assert.equal((await edit(admin.token)).status, 403)
  assert.equal((await setAdmin(owner.token, visitor.user.id, true)).status, 400)
  assert.equal((await setAdmin(owner.token, owner.user.id, false)).status, 400)
  assert.deepEqual((await setAdmin(owner.token, admin.user.id, true)).body.room.adminIds, [admin.user.id])
  assert.equal((await setAdmin(admin.token, admin.user.id, false)).status, 403)
  const edited = await edit(admin.token)
  assert.equal(edited.body.room.name, 'Renamed Workshop')
  assert.equal(edited.body.room.canManage, true)
  assert.equal((await request(`/rooms/${room.id}`, {
    method: 'PATCH', token: admin.token, body: { ...roomInput, name: 'gEnErAl' },
  })).status, 409)
  await setAdmin(owner.token, admin.user.id, false)
  assert.equal((await edit(admin.token)).status, 403)
  assert.equal((await request('/rooms/introductions', { method: 'PATCH', token: owner.token, body: roomInput })).status, 403)
})

test('isolates direct room history, events, interactions, and audio to the canonical pair', async () => {
  const alice = await account('private_alice')
  const bob = await account('private_bob')
  const observer = await account('private_observer')
  const recipient = await connect(bob.token)
  const outsider = await connect(observer.token)
  const sender = await connect(alice.token)
  const leaked = []
  for (const name of ['room:activity', 'rooms:refresh', 'read:updated', 'message:created', 'message:updated', 'stars:changed']) {
    outsider.on(name, payload => leaked.push({ name, payload }))
  }
  const refresh = event(recipient, 'rooms:refresh')
  const direct = (token, userId) => request('/direct', { method: 'POST', token, body: { userId } })
  const [{ body: { room } }, { body: { room: reverse } }] = await Promise.all([
    direct(alice.token, bob.user.id), direct(bob.token, alice.user.id),
  ])
  await refresh
  assert.equal(room.id, reverse.id)
  assert.equal(room.type, 'direct')
  assert.equal(room.name, bob.user.displayName)
  assert.equal(reverse.name, alice.user.displayName)
  assert.equal((await direct(alice.token, alice.user.id)).status, 400)
  const visitor = await guest('Private room visitor')
  assert.equal((await direct(visitor.token, alice.user.id)).status, 403)
  assert.equal((await direct(alice.token, visitor.user.id)).status, 400)
  assert.equal((await request('/rooms', { token: observer.token })).body.rooms.some(r => r.id === room.id), false)
  assert.equal((await join(outsider, room.id)).error.code, 'FORBIDDEN')
  assert.equal((await emit(outsider, 'message:send', message(room.id, 'Intrusion'))).error.code, 'FORBIDDEN')
  assert.equal((await emit(outsider, 'typing:set', { roomId: room.id, isTyping: true })).error.code, 'FORBIDDEN')
  await join(sender, room.id)
  const activity = event(recipient, 'room:activity')
  const { data: { message: secret } } = await emit(sender, 'message:send', message(room.id, 'Private text'))
  assert.equal((await activity).lastMessage.id, secret.id)
  const path = `/rooms/${room.id}`
  const readEvent = event(sender, 'read:updated')
  assert.equal((await request(`${path}/read`, {
    method: 'POST', token: bob.token, body: { messageId: secret.id },
  })).status, 200)
  assert.equal((await readEvent).user.id, bob.user.id)
  const audio = await uploadVoice(room.id, alice.token)
  assert.equal(audio.status, 201)
  const audioUrl = `${url}${audio.body.voice.url}`
  const download = token => fetch(audioUrl, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal((await download(observer.token)).status, 403)
  assert.equal((await download(visitor.token)).status, 403)
  assert.equal((await download(alice.token)).status, 200)
  assert.equal((await download(bob.token)).status, 403)
  assert.equal((await fetch(`${audioUrl}?token=${alice.token}`)).status, 401)
  assert.equal((await uploadVoice(room.id, observer.token)).status, 403)
  const voicePayload = { roomId: room.id, type: 'voice', voiceId: audio.body.voice.id, clientMessageId: randomUUID() }
  await join(sender, 'general')
  assert.equal((await emit(sender, 'message:send', { ...voicePayload, roomId: 'general' })).error.code, 'FORBIDDEN')
  await join(sender, room.id)
  assert.equal((await emit(sender, 'message:send', voicePayload)).ok, true)
  const authorizedDownload = await download(bob.token)
  assert.equal(authorizedDownload.status, 200)
  assert.deepEqual(Buffer.from(await authorizedDownload.arrayBuffer()), oggFixture)
  assert.equal((await download(observer.token)).status, 403)
  for (const [endpoint, method, body] of [
    [`${path}/messages`, 'GET'], [`${path}/search?q=Private`, 'GET'], [`${path}/pins`, 'GET'],
    [`${path}/read`, 'POST', { messageId: secret.id }], [path, 'PATCH', { name: 'Public', description: '' }],
    [`${path}/admins`, 'PUT', { userId: observer.user.id, admin: true }],
    [`/messages/${secret.id}/reaction`, 'PUT', { emoji: '👍', active: true }],
    [`/messages/${secret.id}/vote`, 'PUT', { optionId: '0' }],
    [`/messages/${secret.id}/pin`, 'PUT', { pinned: true }],
    [`/messages/${secret.id}/star`, 'PUT', { starred: true }],
  ]) {
    assert.equal((await request(endpoint, { method, token: observer.token, body })).status, 403, endpoint)
  }
  await join(outsider, 'general')
  assert.deepEqual(leaked, [])
})

test('advances read markers monotonically and gives unread counts and seen status to the right viewers', async () => {
  const author = await guest('Receipt author')
  const reader = await guest('Receipt reader')
  const sender = await connect(author.token)
  await join(sender, 'introductions')
  const first = (await emit(sender, 'message:send', message('introductions', 'Receipt first'))).data.message
  const second = (await emit(sender, 'message:send', message('introductions', 'Receipt second'))).data.message
  const roomFor = async token => (await request('/rooms', { token })).body.rooms.find(r => r.id === 'introductions')
  const before = await roomFor(reader.token)
  assert.equal(before.lastMessagePreview, 'Receipt second')
  const read = messageId => request('/rooms/introductions/read', { method: 'POST', token: reader.token, body: { messageId } })
  await Promise.all([read(second.id), read(first.id)])
  const newest = await read(second.id)
  assert.equal(newest.body.lastReadMessageId, second.id)
  assert.deepEqual((await read(first.id)).body, newest.body)
  assert.equal((await roomFor(reader.token)).unreadCount, 0)
  const previousCount = (await roomFor(author.token)).unreadCount
  await emit(sender, 'message:send', message('introductions', 'Receipt third'))
  assert.equal((await roomFor(author.token)).unreadCount, previousCount)
  assert.equal((await roomFor(reader.token)).unreadCount, 1)
  const { body: { messages } } = await request('/rooms/introductions/messages', { token: author.token })
  assert.deepEqual(messages.find(m => m.id === first.id).seenBy, [reader.user])
  assert.deepEqual(messages.find(m => m.text === 'Receipt third').seenBy, [])
})

test('validates reply scope, treats search as literal, and preserves canonical interaction state', async () => {
  const author = await guest('Feature author')
  const peer = await guest('Feature peer')
  const socket = await connect(author.token)
  await join(socket, 'general')
  const original = (await emit(socket, 'message:send', message('general', 'Exact a.*b'))).data.message
  await emit(socket, 'message:send', message('general', 'Not exact alphabetb'))
  assert.deepEqual((await request('/rooms/general/search?q=a.*b', { token: peer.token })).body.messages.map(m => m.id), [original.id])
  await join(socket, 'random')
  const crossRoom = { ...message('random', 'Cross-room quote'), replyToId: original.id }
  assert.equal((await emit(socket, 'message:send', crossRoom)).error.code, 'INVALID_INPUT')
  await join(socket, 'general')
  const pollPayload = { roomId: 'general', clientMessageId: randomUUID(), type: 'poll', replyToId: original.id,
    poll: { question: 'Which?', options: ['First', 'Second'] },
  }
  const { data: { message: poll } } = await emit(socket, 'message:send', pollPayload)
  assert.deepEqual(poll.replyTo, { id: original.id, sender: { id: author.user.id, displayName: author.user.displayName },
    text: 'Exact a.*b', type: 'text' })
  assert.equal((await emit(socket, 'message:send', { ...pollPayload, poll: { ...pollPayload.poll, options: ['A', 'B'] } })).error.code, 'CONFLICT')
  const mutate = (id, kind, token, body) => request(`/messages/${id}/${kind}`, { method: 'PUT', token, body })
  const update = event(socket, 'message:updated')
  const react = (token, active) => mutate(poll.id, 'reaction', token, { emoji: '👍', active })
  await Promise.all([react(author.token, true), react(author.token, true), react(peer.token, true)])
  assert.equal((await update).message.id, poll.id)
  assert.deepEqual((await react(author.token, false)).body.message.reactions, [{ emoji: '👍', userIds: [peer.user.id] }])
  const [first, second] = poll.poll.options
  const vote = (token, optionId) => mutate(poll.id, 'vote', token, { optionId })
  await Promise.all([vote(author.token, first.id), vote(peer.token, first.id)])
  const voted = (await vote(peer.token, second.id)).body.message.poll
  assert.equal(voted.totalVotes, 2)
  assert.deepEqual(voted.options.map(option => option.voterIds), [[author.user.id], [peer.user.id]])
  assert.equal((await vote(peer.token, 'nonexistent')).status, 400)
  const pinned = (await mutate(poll.id, 'pin', peer.token, { pinned: true })).body.message
  assert.equal(pinned.pinnedBy.id, peer.user.id)
  assert.equal((await request('/rooms/general/pins', { token: author.token })).body.messages[0].id, poll.id)
  const stars = event(socket, 'stars:changed')
  await mutate(poll.id, 'star', author.token, { starred: true })
  assert.deepEqual(await stars, { messageId: poll.id, starred: true })
  assert.deepEqual((await request('/me/stars', { token: peer.token })).body.messageIds, [])
  const saved = (await request('/stars', { token: author.token })).body.messages
  assert.deepEqual(saved[0].room, { id: 'general', name: 'General', type: 'public' })
  assert.equal(saved[0].id, poll.id)
})

const oggFixture = Buffer.from([0x4f, 0x67, 0x67, 0x53, 0, 2, ...new Array(21).fill(0)])

async function uploadVoice(roomId, token, {
  data = oggFixture, mime = 'audio/ogg; codecs=opus', duration = 1000, uploadId = randomUUID(),
} = {}) {
  const response = await fetch(`${url}/api/rooms/${roomId}/voice?uploadId=${uploadId}&durationMs=${duration}`, {
    method: 'POST', headers: { 'Content-Type': mime, ...(token && { Authorization: `Bearer ${token}` }) }, body: data,
  })
  return { status: response.status, body: await response.json() }
}

test('bounds and authenticates voice uploads, then attaches and retains one durable copy', async () => {
  const author = await guest('Voice author')
  const peer = await guest('Voice peer')
  assert.equal((await uploadVoice('general', undefined, { data: Buffer.alloc(5 * 1024 * 1024 + 1) })).status, 401)
  for (const options of [
    { data: Buffer.alloc(0) }, { data: Buffer.from('not audio') }, { mime: 'image/png' },
    { data: Buffer.alloc(5 * 1024 * 1024 + 1) }, { duration: 120001 },
  ]) assert.equal((await uploadVoice('general', author.token, options)).status, 400)
  const uploadId = randomUUID()
  const result = await uploadVoice('general', author.token, { uploadId })
  assert.equal(result.status, 201)
  const { voice } = result.body
  const expired = await uploadVoice('general', author.token)
  await mongo.db(databaseName).collection('voiceUploads').updateOne(
    { _id: new ObjectId(expired.body.voice.id) }, { $set: { expiresAt: new Date(0) } },
  )
  assert.equal((await fetch(`${url}${expired.body.voice.url}`, { headers: { Authorization: `Bearer ${author.token}` } })).status, 404)
  assert.deepEqual((await uploadVoice('general', author.token, { uploadId })).body.voice, voice)
  const socket = await connect(author.token)
  const peerSocket = await connect(peer.token)
  await Promise.all([join(socket, 'general'), join(peerSocket, 'general')])
  const payload = { roomId: 'general', type: 'voice', voiceId: voice.id, clientMessageId: randomUUID() }
  assert.equal((await emit(peerSocket, 'message:send', payload)).error.code, 'FORBIDDEN')
  const saved = await emit(socket, 'message:send', payload)
  assert.deepEqual(saved.data.message.voice, voice)
  assert.deepEqual(await emit(socket, 'message:send', payload), saved)
  assert.equal((await emit(socket, 'message:send', { ...payload, clientMessageId: randomUUID() })).error.code, 'CONFLICT')
  await mongo.db(databaseName).collection('voiceUploads').deleteOne({ _id: new ObjectId(voice.id) })
  const res = await fetch(`${url}${voice.url}`, { headers: { Authorization: `Bearer ${peer.token}` } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('Content-Type'), 'audio/ogg')
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), oggFixture)
  assert.deepEqual((await uploadVoice('general', author.token, { uploadId })).body.voice, voice)
})

test('publishes concurrent interaction snapshots in the order they become durable', async () => {
  const actors = await Promise.all(['One', 'Two', 'Three', 'Four'].map(n => guest(`Concurrent voter ${n}`)))
  const sender = await connect(actors[0].token)
  await join(sender, 'random')
  const { data: { message: entry } } = await emit(sender, 'message:send', message('random', 'Concurrent reactions'))
  const emojis = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🔥']
  const expectedCount = actors.length * emojis.length
  const counts = []
  sender.on('message:updated', ({ message }) => {
    if (message.id !== entry.id) return
    counts.push(message.reactions.reduce((sum, reaction) => sum + reaction.userIds.length, 0))
  })
  const delivered = event(sender, 'message:updated', () => counts.length === expectedCount)
  await Promise.all(actors.flatMap(({ token }) => emojis.map(async emoji => {
    const result = await request(`/messages/${entry.id}/reaction`, {
      method: 'PUT', token, body: { emoji, active: true },
    })
    assert.equal(result.status, 200)
  })))
  await delivered
  assert.deepEqual(counts, Array.from({ length: expectedCount }, (_, index) => index + 1))
})

test('retains a legacy token created after the migration scan', async () => {
  const db = mongo.db(`relay_test_${randomUUID().replaceAll('-', '')}`)
  try {
    const users = db.collection('users')
    const sessions = db.collection('sessions')
    const first = { _id: new ObjectId(), tokenHash: 'existing-legacy-hash' }
    const late = { _id: new ObjectId(), tokenHash: 'concurrent-legacy-hash' }
    await users.createIndex({ tokenHash: 1 }, { unique: true })
    await users.insertOne(first)
    const usersWithLegacyWriter = new Proxy(users, {
      get(collection, key) {
        if (key === 'dropIndex') {
          return async name => {
            await users.insertOne(late)
            return users.dropIndex(name)
          }
        }
        const method = collection[key]
        return typeof method === 'function' ? method.bind(collection) : method
      },
    })
    await migrateLegacyGuests(usersWithLegacyWriter, sessions)
    assert.equal((await sessions.findOne({ _id: first.tokenHash })).userId.toHexString(), first._id.toHexString())
    assert.equal((await users.findOne({ _id: first._id })).tokenHash, undefined)
    assert.equal((await users.findOne({ _id: late._id })).tokenHash, late.tokenHash)
    assert.equal(await sessions.findOne({ _id: late.tokenHash }), null)

    await migrateLegacyGuests(users, sessions)
    assert.equal((await sessions.findOne({ _id: late.tokenHash })).userId.toHexString(), late._id.toHexString())
    assert.equal((await users.findOne({ _id: late._id })).tokenHash, undefined)
  } finally {
    await db.dropDatabase()
  }
})

test('lets guests rename General while keeping the stable ID and ownerless permissions after restart', async () => {
  const visitor = await guest('Shared metadata editor')
  const socket = await connect(visitor.token)
  const rename = (body, token = visitor.token) => request('/rooms/general', { method: 'PATCH', token, body })
  assert.equal((await rename({ name: 'Random', description: 'Conflict' })).status, 409)
  assert.equal((await rename({ name: '', description: '' })).status, 400)
  assert.equal((await rename({ name: 'Welcome', description: 'Shared room' }, 'invalid')).status, 401)
  const updated = event(socket, 'room:updated')
  const response = await rename({ name: 'Welcome', description: 'Shared room' })
  assert.equal(response.status, 200)
  assert.equal(response.body.room.id, 'general')
  assert.equal(response.body.room.canManage, true)
  assert.equal(response.body.room.sharedEditable, true)
  assert.equal(response.body.room.canManageMembers, false)
  assert.equal(response.body.room.ownerId, null)
  assert.deepEqual(response.body.room.adminIds, [])
  assert.deepEqual(response.body.room.memberIds, [])
  const announcement = (await updated).room
  assert.equal(announcement.name, 'Welcome')
  assert.equal(announcement.canManage, undefined)
  assert.equal(announcement.canManageMembers, undefined)
  await server.close()
  await startServer()
  const { body: { rooms } } = await request('/rooms', { token: visitor.token })
  const general = rooms.find(room => room.id === 'general')
  assert.equal(general.name, 'Welcome')
  assert.equal(general.description, 'Shared room')
  assert.equal(general.canManage, true)
  assert.equal((await request('/rooms/general/search?q=Legacy', { token: visitor.token })).body.messages[0].text, 'Legacy message')
})

test('persists picked public-room members and protects owner and administrator membership', async () => {
  await server.close()
  await startServer()
  const owner = await account('explicit_owner')
  const admin = await account('explicit_admin')
  const member = await account('explicit_member')
  const outsider = await account('explicit_outsider')
  const visitor = await guest('Unregistered selection')
  const observer = await connect(visitor.token)
  const create = (name, memberIds) => request('/rooms', { method: 'POST', token: owner.token, body: { name, memberIds } })
  assert.equal((await create('Rejected guest selection', [visitor.user.id])).status, 400)
  assert.equal((await create('Rejected unknown account', [new ObjectId().toHexString()])).status, 400)
  assert.equal((await create('Rejected malformed selection', owner.user.id)).status, 400)
  const created = await create('Explicit People', [member.user.id, owner.user.id, member.user.id])
  assert.equal(created.status, 201)
  const room = created.body.room
  assert.deepEqual(room.memberIds, [owner.user.id, member.user.id])
  assert.deepEqual(room.members, [owner.user, member.user])
  assert.deepEqual(room.participants, [])
  assert.equal(room.canManageMembers, true)
  assert.equal(room.sharedEditable, false)
  const setMember = (actor, userId, member, roomId = room.id) => request(`/rooms/${roomId}/members`, {
    method: 'PUT', token: actor.token, body: { userId, member },
  })
  const setAdmin = (userId, admin) => request(`/rooms/${room.id}/admins`, {
    method: 'PUT', token: owner.token, body: { userId, admin },
  })
  assert.equal((await setMember(owner, member.user.id, true, 'general')).status, 403)
  assert.equal((await setMember(owner, visitor.user.id, true)).status, 400)
  assert.equal((await setMember(member, outsider.user.id, true)).status, 403)
  assert.equal((await setMember(owner, owner.user.id, false)).status, 400)
  const promoted = await setAdmin(admin.user.id, true)
  assert.deepEqual(promoted.body.room.memberIds, [owner.user.id, member.user.id, admin.user.id])
  assert.equal((await setMember(owner, admin.user.id, false)).status, 400)
  const update = event(observer, 'room:updated', ({ room }) => room.memberIds.includes(outsider.user.id))
  const added = await setMember(admin, outsider.user.id, true)
  assert.equal(added.body.room.canManageMembers, true)
  assert.deepEqual((await update).room.members, [owner.user, member.user, admin.user, outsider.user])
  const addedAgain = await setMember(admin, outsider.user.id, true)
  assert.deepEqual(addedAgain.body.room.memberIds, added.body.room.memberIds)
  const removed = await setMember(admin, member.user.id, false)
  assert.deepEqual(removed.body.room.memberIds, [owner.user.id, admin.user.id, outsider.user.id])
  assert.deepEqual((await setAdmin(admin.user.id, false)).body.room.memberIds, removed.body.room.memberIds)
  assert.equal((await setMember(admin, outsider.user.id, false)).status, 403)
  const after = (await request('/rooms', { token: outsider.token })).body.rooms.find(entry => entry.id === room.id)
  assert.equal(after.canManage, false)
  assert.equal(after.canManageMembers, false)
  assert.deepEqual(after.memberIds, removed.body.room.memberIds)
  assert.equal((await join(observer, room.id)).ok, true)
  await server.close()
  await startServer()
  const persisted = (await request('/rooms', { token: visitor.token })).body.rooms.find(entry => entry.id === room.id)
  assert.deepEqual(persisted.members, [owner.user, admin.user, outsider.user])
})

test('includes the owner in the deduplicated 200-member cap and backfills old room roles', async () => {
  const owner = await account('member_cap_owner')
  const accounts = Array.from({ length: 200 }, (_, i) => ({
    _id: new ObjectId(), username: `cap_account_${i}`, displayName: `Cap Account ${i}`, lastSeen: new Date(0),
  }))
  const db = mongo.db(databaseName)
  await db.collection('users').insertMany(accounts)
  const ids = accounts.map(record => record._id.toHexString())
  const create = (name, memberIds) => request('/rooms', { method: 'POST', token: owner.token, body: { name, memberIds } })
  assert.equal((await create('Above Member Cap', ids)).status, 400)
  const cap = await create('Exact Member Cap', [owner.user.id, ...ids.slice(0, 199), ids[0]])
  assert.equal(cap.status, 201)
  const room = cap.body.room
  assert.equal(room.memberIds.length, 200)
  const put = (path, body) => request(path, { method: 'PUT', token: owner.token, body })
  assert.equal((await put(`/rooms/${room.id}/members`, { userId: ids[199], member: true })).status, 409)
  assert.equal((await put(`/rooms/${room.id}/admins`, { userId: ids[199], admin: true })).status, 409)
  const createdAt = new Date()
  const legacyId = new ObjectId().toHexString()
  await db.collection('rooms').insertOne({
    _id: legacyId, type: 'public', name: 'Role Backfill Room', nameKey: 'role backfill room', description: '',
    ownerId: owner.user.id, adminIds: [ids[0]], createdAt,
  })
  await server.close()
  await startServer()
  const migrated = await db.collection('rooms').findOne({ _id: legacyId })
  assert.deepEqual(migrated.memberIds, [owner.user.id, ids[0]])
  const listed = (await request('/rooms', { token: owner.token })).body.rooms.find(entry => entry.id === legacyId)
  assert.deepEqual(listed.memberIds, [owner.user.id, ids[0]])
})

test('lists account suggestions with online matches first even beyond the offline result limit', async () => {
  await mongo.db(databaseName).collection('users').insertMany(Array.from({ length: 31 }, (_, index) => ({
    _id: new ObjectId(), username: `presence_account_${index}`, displayName: `Presence Account ${index}`, lastSeen: new Date(0),
  })))
  const online = await account('presence_account_online', { displayName: 'Presence Account Zebra' })
  const searcher = await guest('Presence Account Guest')
  const socket = await connect(online.token)
  await join(socket, 'general')
  const { body: { users } } = await request('/users?q=presence%20account', { token: searcher.token })
  assert.equal(users.length, 30)
  const { lastSeen, ...first } = users[0]
  assert.deepEqual(first, { ...online.user, online: true })
  assert.equal(new Date(lastSeen).toISOString(), lastSeen)
  for (const user of users) {
    assert.equal(typeof user.username, 'string')
    assert.equal(user.isGuest, false)
    assert.equal(new Date(user.lastSeen).toISOString(), user.lastSeen)
  }
  assert.ok(users.slice(1).every(user => user.online === false))
})

const removeMessage = (id, token) => request(`/messages/${id}`, { method: 'DELETE', token })
const setMessageFlag = (id, flag, token, body) => request(`/messages/${id}/${flag}`, { method: 'PUT', token, body })

test('deletes owned text for everyone and clears all derived visibility while retaining the reply body', async () => {
  const author = await guest('Removal author')
  const peer = await guest('Removal peer')
  const source = await connect(author.token)
  const otherRoom = await connect(peer.token)
  const roomId = 'random'
  const path = `/rooms/${roomId}`
  await join(source, roomId)
  await join(otherRoom, 'introductions')
  const payload = message(roomId, 'Unique scrub target')
  const { data: { message: original } } = await emit(source, 'message:send', payload)
  const replyInput = { ...message(roomId, 'Reply body stays'), replyToId: original.id }
  const { data: { message: reply } } = await emit(source, 'message:send', replyInput)
  assert.equal(reply.replyTo.text, payload.text)
  const lastPayload = message(roomId, 'Last preview target')
  const { data: { message: last } } = await emit(source, 'message:send', lastPayload)
  const roomFor = async token => (await request('/rooms', { token })).body.rooms.find(room => room.id === roomId)
  const before = await roomFor(peer.token)
  assert.equal(before.lastMessagePreview, lastPayload.text)
  assert.equal((await setMessageFlag(original.id, 'pin', peer.token, { pinned: true })).status, 200)
  for (const person of [peer, author]) {
    assert.equal((await setMessageFlag(original.id, 'star', person.token, { starred: true })).status, 200)
  }
  assert.equal((await removeMessage(original.id, peer.token)).status, 403)
  assert.equal((await removeMessage(original.id)).status, 401)
  assert.equal((await removeMessage(new ObjectId().toHexString(), author.token)).status, 404)
  const deletion = event(otherRoom, 'message:deleted')
  const removed = await removeMessage(original.id, author.token)
  const expected = { roomId, messageId: original.id, clientMessageId: payload.clientMessageId, senderId: author.user.id }
  assert.deepEqual(removed, { status: 200, body: expected })
  assert.deepEqual(await deletion, expected)
  assert.deepEqual(await removeMessage(original.id, author.token), removed)
  assert.equal((await removeMessage(original.id, peer.token)).status, 403)
  assert.equal((await removeMessage(last.id, author.token)).status, 200)
  const history = (await request(`${path}/messages`, { token: peer.token })).body.messages
  assert.ok(history.every(row => row.id !== original.id && row.id !== last.id))
  assert.equal(history.find(row => row.id === reply.id).text, replyInput.text)
  assert.equal(history.find(row => row.id === reply.id).replyTo, null)
  assert.deepEqual((await request(`${path}/search?q=Unique%20scrub`, { token: peer.token })).body.messages, [])
  assert.deepEqual((await request(`${path}/pins`, { token: peer.token })).body.messages, [])
  for (const person of [peer, author]) {
    assert.deepEqual((await request('/stars', { token: person.token })).body.messages, [])
    assert.deepEqual((await request('/me/stars', { token: person.token })).body.messageIds, [])
  }
  const after = await roomFor(peer.token)
  assert.equal(after.lastMessagePreview, replyInput.text)
  assert.equal(after.unreadCount, before.unreadCount - 2)
  const db = mongo.db(databaseName)
  const stored = await db.collection('messages').findOne({ _id: new ObjectId(original.id) })
  assert.deepEqual(Object.keys(stored).sort(), ['_id', 'clientMessageId', 'createdAt', 'deletedAt', 'roomId', 'sender'])
  assert.deepEqual(stored.sender, { id: author.user.id })
  assert.equal((await db.collection('messages').findOne({ _id: new ObjectId(reply.id) })).replyTo, undefined)
  assert.deepEqual((await db.collection('stars').findOne({ _id: peer.user.id })).messageIds, [])
  assert.equal((await setMessageFlag(original.id, 'star', peer.token, { starred: true })).status, 404)
  assert.equal((await request(`${path}/read`, { method: 'POST', token: peer.token, body: { messageId: original.id } })).status, 400)
  const retriedReply = await emit(source, 'message:send', replyInput)
  assert.equal(retriedReply.data.message.id, reply.id)
  assert.equal(retriedReply.data.message.replyTo, null)
  const retryRemoved = await emit(source, 'message:send', payload)
  assert.equal(retryRemoved.error.code, 'MESSAGE_DELETED')
  assert.deepEqual(retryRemoved.error.deletion, expected)

  // Simulate stale stored stars and quotes from an interrupted secondary cleanup.
  await db.collection('stars').updateOne({ _id: peer.user.id }, { $addToSet: { messageIds: new ObjectId(original.id) } })
  await db.collection('messages').updateOne({ _id: new ObjectId(reply.id) }, { $set: { replyTo: reply.replyTo } })
  assert.deepEqual((await request('/me/stars', { token: peer.token })).body.messageIds, [])
  assert.equal((await request(`${path}/search?q=Reply%20body`, { token: peer.token })).body.messages[0].replyTo, null)
  await server.close()
  await startServer()
  assert.deepEqual((await db.collection('stars').findOne({ _id: peer.user.id })).messageIds, [])
  assert.equal((await db.collection('messages').findOne({ _id: new ObjectId(reply.id) })).replyTo, undefined)
  const restarted = await connect(author.token)
  await join(restarted, roomId)
  assert.equal((await emit(restarted, 'message:send', payload)).error.code, 'MESSAGE_DELETED')
})

test('deletes DM poll and voice with event privacy and removes both recording copies', async () => {
  const author = await account('delete_dm_author')
  const peer = await account('delete_dm_peer')
  const observer = await guest('Deletion outsider')
  const source = await connect(author.token)
  const recipient = await connect(peer.token)
  const outsider = await connect(observer.token)
  await join(recipient, 'general')
  await join(outsider, 'general')
  const deletedOutside = []
  const refreshOutside = []
  outsider.on('message:deleted', value => deletedOutside.push(value))
  outsider.on('rooms:refresh', value => refreshOutside.push(value))
  const { body: { room } } = await request('/direct', { method: 'POST', token: author.token, body: { userId: peer.user.id } })
  const roomId = room.id
  await join(source, roomId)
  const pollInput = { roomId, type: 'poll', clientMessageId: randomUUID(), poll: { question: 'Remove poll?', options: ['Yes', 'No'] } }
  const { data: { message: poll } } = await emit(source, 'message:send', pollInput)
  const { body: { voice } } = await uploadVoice(roomId, author.token)
  const voiceInput = { roomId, type: 'voice', clientMessageId: randomUUID(), voiceId: voice.id }
  const { data: { message: recording } } = await emit(source, 'message:send', voiceInput)
  const download = token => fetch(`${url}${voice.url}`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal((await download(peer.token)).status, 200)
  assert.equal((await removeMessage(poll.id, observer.token)).status, 403)
  assert.equal((await removeMessage(poll.id, peer.token)).status, 403)
  for (const row of [poll, recording]) {
    const deleted = event(recipient, 'message:deleted')
    const refreshed = event(recipient, 'rooms:refresh')
    const result = await removeMessage(row.id, author.token)
    assert.deepEqual(result, { status: 200, body: { roomId, messageId: row.id, clientMessageId: row.clientMessageId, senderId: author.user.id } })
    assert.deepEqual(await deleted, result.body)
    await refreshed
  }
  assert.deepEqual(deletedOutside, [])
  assert.deepEqual(refreshOutside, [])
  assert.equal((await download(author.token)).status, 404)
  assert.equal((await download(peer.token)).status, 404)
  assert.equal(await mongo.db(databaseName).collection('voiceUploads').findOne({ _id: new ObjectId(voice.id) }), null)
  assert.equal((await emit(source, 'message:send', voiceInput)).error.code, 'MESSAGE_DELETED')
  assert.equal((await setMessageFlag(poll.id, 'vote', author.token, { optionId: '0' })).status, 404)
  assert.deepEqual((await request(`/rooms/${roomId}/messages`, { token: peer.token })).body.messages, [])
})

test('serializes deletion with concurrent mutations, sends and retry acknowledgments', async () => {
  const logStart = loggedErrors.length
  const author = await guest('Deletion race source')
  const peer = await guest('Deletion race viewer')
  const roomId = 'introductions'
  const source = await connect(author.token)
  const otherSource = await connect(author.token)
  const listener = await connect(peer.token)
  await Promise.all([source, otherSource, listener].map(socket => join(socket, roomId)))
  const originalInput = message(roomId, 'Race target')
  const { data: { message: original } } = await emit(source, 'message:send', originalInput)
  const reply = { ...message(roomId, 'Concurrent reply'), replyToId: original.id }
  const events = []
  for (const type of ['message:created', 'message:updated', 'message:deleted']) {
    listener.on(type, payload => events.push({ type, payload }))
  }
  const [deleted, overwritten, sent, retry] = await Promise.all([
    removeMessage(original.id, author.token),
    setMessageFlag(original.id, 'reaction', peer.token, { emoji: '👍', active: true }),
    emit(otherSource, 'message:send', reply),
    emit(source, 'message:send', originalInput),
  ])
  assert.equal(deleted.status, 200)
  assert.ok([200, 404].includes(overwritten.status))
  assert.equal(sent.ok, true)
  assert.ok(retry.ok || retry.error.code === 'MESSAGE_DELETED')
  // Socket acknowledgment barriers ensure all publications have reached the listener.
  await join(listener, roomId)
  const deletedIndex = events.findIndex(entry => entry.type === 'message:deleted')
  assert.ok(deletedIndex >= 0)
  assert.ok(events.slice(deletedIndex + 1).every(({ payload }) =>
    payload.message?.id !== original.id && payload.message?.replyTo?.id !== original.id))
  const result = await request(`/rooms/${roomId}/messages`, { token: peer.token })
  assert.equal(result.body.messages.find(row => row.id === original.id), undefined)
  assert.equal(result.body.messages.find(row => row.id === sent.data.message.id).replyTo, null)
  const later = await emit(otherSource, 'message:send', { ...reply, clientMessageId: randomUUID() })
  assert.equal(later.data.message.replyTo, null)
  assert.equal((await emit(source, 'message:send', originalInput)).error.code, 'MESSAGE_DELETED')
  assert.deepEqual(loggedErrors.slice(logStart), [])
})

test('reconciles only the reconnecting sender’s deleted pending IDs in the authorized room', async () => {
  const author = await account('reconcile_author')
  const peer = await account('reconcile_peer')
  const observer = await guest('Rejoin observer')
  const { body: { room } } = await request('/direct', {
    method: 'POST', token: author.token, body: { userId: peer.user.id },
  })
  const source = await connect(author.token)
  const recipient = await connect(peer.token)
  const outsider = await connect(observer.token)
  await Promise.all([source, recipient].map(socket => join(socket, room.id)))
  const original = message(room.id, 'Deleted while sender is offline')
  const other = message(room.id, 'Deleted by the other person')
  const { data: { message: own } } = await emit(source, 'message:send', original)
  const { data: { message: their } } = await emit(recipient, 'message:send', other)
  source.disconnect()
  const { body: ownDeletion } = await removeMessage(own.id, author.token)
  await removeMessage(their.id, peer.token)
  const reconnected = await connect(author.token)
  const ids = [original.clientMessageId.toUpperCase(), other.clientMessageId, randomUUID()]
  const reconcile = (socket, roomId, pendingClientMessageIds) => emit(socket, 'room:join', {
    roomId, pendingClientMessageIds,
  })
  assert.deepEqual(await reconcile(reconnected, room.id, ids), {
    ok: true, data: { roomId: room.id, deletedMessages: [ownDeletion] },
  })
  assert.deepEqual(await reconcile(reconnected, room.id, []), {
    ok: true, data: { roomId: room.id, deletedMessages: [] },
  })
  assert.deepEqual(await join(reconnected, room.id), { ok: true, data: { roomId: room.id } })
  assert.equal((await reconcile(reconnected, room.id, Array.from({ length: 101 }, () => randomUUID()))).error.code, 'INVALID_INPUT')
  assert.equal((await reconcile(reconnected, room.id, ['malformed'])).error.code, 'INVALID_INPUT')
  assert.equal((await reconcile(outsider, room.id, ids)).error.code, 'FORBIDDEN')
  assert.deepEqual(await reconcile(reconnected, 'general', ids), {
    ok: true, data: { roomId: 'general', deletedMessages: [] },
  })
  assert.deepEqual((await request(`/rooms/${room.id}/messages`, { token: author.token })).body.messages, [])
})

test('holds deletion until an in-flight direct room preview has been published', async t => {
  const author = await account('opening_author')
  const peer = await account('opening_peer')
  const openDirect = () => request('/direct', { method: 'POST', token: author.token, body: { userId: peer.user.id } })
  const { body: { room } } = await openDirect()
  const source = await connect(author.token)
  await join(source, room.id)
  const target = message(room.id, 'Preview captured before concurrent deletion')
  const { data: { message: original } } = await emit(source, 'message:send', target)
  const captured = Promise.withResolvers()
  const release = Promise.withResolvers()
  const aggregate = Collection.prototype.aggregate
  // Pause the real aggregation result before it becomes an HTTP response.
  const hydration = t.mock.method(Collection.prototype, 'aggregate', function (pipeline, options) {
    const cursor = aggregate.call(this, pipeline, options)
    if (this.collectionName !== 'rooms' || pipeline[0]?.$match?._id !== room.id) return cursor
    const toArray = cursor.toArray.bind(cursor)
    cursor.toArray = async () => {
      const records = await toArray()
      captured.resolve()
      await release.promise
      return records
    }
    return cursor
  })
  const opening = openDirect()
  let deletion
  let stateWhilePreviewPending
  try {
    await Promise.race([
      captured.promise,
      opening.then(() => assert.fail('Direct-room response completed before hydration was captured.')),
    ])
    deletion = removeMessage(original.id, author.token)
    const state = await Promise.race([
      deletion.then(() => 'deleted'),
      new Promise(resolve => setTimeout(() => resolve('preview pending'), 300)),
    ])
    stateWhilePreviewPending = state
  } finally {
    release.resolve()
    hydration.mock.restore()
  }
  const [opened, deleted] = await Promise.all([opening, deletion])
  assert.equal(stateWhilePreviewPending, 'preview pending')
  assert.equal(opened.body.room.lastMessagePreview, target.text)
  assert.equal(deleted.status, 200)
  assert.equal((await openDirect()).body.room.lastMessagePreview, '')
})

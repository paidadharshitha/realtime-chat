import { ChatError, describeError, invalidInput, reportFailure } from '../services/errors.js'
import { createRateLimit } from '../services/rate-limit.js'
import { parseRoomId } from '../services/validation.js'

const chatChannel = roomId => `chat:${roomId}`
const userChannel = userId => `user:${userId}`
const sessionChannel = sessionId => `session:${sessionId}`
const participantChannels = room => room.participantIds.map(userChannel)

export function registerChatSockets(io, { chat, presence, logger }) {
  const { accounts, rooms, messages, inWriteOrder } = chat
  const limitMessages = createRateLimit(120)
  const limitRoomChanges = createRateLimit(60)
  const limitTyping = createRateLimit(120)
  const pending = new Set()
  let closing = false

  const notifications = {
    disconnectSession: sessionId => io.in(sessionChannel(sessionId)).disconnectSockets(true),
    publicRoom: (event, room) => io.emit(event, { room }),
    directRoom: room => io.to(participantChannels(room)).emit('rooms:refresh', {}),
    messageUpdated: (room, message) => io.to(chatChannel(room._id)).emit('message:updated', { message }),
    messageDeleted(room, deletion) {
      const audience = room.type === 'public' ? io : io.to(participantChannels(room))
      audience.emit('message:deleted', deletion)
      audience.emit('rooms:refresh', {})
    },
    star: (user, star) => io.to(userChannel(user.id)).emit('stars:changed', star),
    read(room, receipt) {
      const audience = room.type === 'direct' ? participantChannels(room) : [userChannel(receipt.user.id)]
      io.to([chatChannel(room._id), ...audience]).emit('read:updated', receipt)
    },
  }

  function messageCreated(room, message) {
    io.to(chatChannel(room._id)).emit('message:created', { message })
    const { id, text, type, createdAt } = message
    const audience = room.type === 'public' ? io : io.to(participantChannels(room))
    audience.emit('room:activity', {
      roomId: room._id, lastMessage: { id, senderId: message.sender.id, text, type, createdAt },
    })
  }

  function errorAck(error, ack) {
    const { error: details } = describeError(error, logger)
    ack?.({ ok: false, error: details })
  }

  io.use(async (socket, next) => {
    try {
      socket.data.auth = await accounts.authenticate(socket.handshake.auth?.token)
      next()
    } catch (error) {
      const { error: details } = describeError(error, logger)
      const connectError = new Error(details.message)
      connectError.data = details
      next(connectError)
    }
  })

  io.on('connection', socket => {
    const initial = socket.data.auth
    const token = socket.handshake.auth.token
    let user = initial.user
    let roomId = null
    let typing = false
    let registeredPresence = false
    let expiresTimer
    let queued = 0

    function disconnectAtExpiry() {
      const remaining = initial.expiresAt.getTime() - Date.now()
      if (remaining <= 0) return socket.disconnect(true)
      expiresTimer = setTimeout(disconnectAtExpiry, Math.min(remaining, 2_147_483_647))
      expiresTimer.unref()
    }

    const ready = (async () => {
      await socket.join(sessionChannel(initial.sessionId))
      // An HTTP request can revoke the credential between middleware and connection.
      await accounts.authenticate(token)
      if (!socket.connected) return
      await socket.join(userChannel(user.id))
      if (!socket.connected) return
      presence.connected(user.id)
      registeredPresence = true
      disconnectAtExpiry()
    })().catch(error => {
      if (error?.code !== 'UNAUTHORIZED') reportFailure(error, logger)
      socket.disconnect(true)
    }).finally(() => pending.delete(ready))
    pending.add(ready)
    let queue = ready

    function setTyping(value) {
      typing = value
      socket.to(chatChannel(roomId)).emit('typing:changed', { roomId, user, isTyping: value })
    }

    async function leaveRoom() {
      if (!roomId) return
      if (typing) setTyping(false)
      await socket.leave(chatChannel(roomId))
      roomId = null
    }

    async function requireJoined(value) {
      const room = await rooms.requireRoom(value, user)
      if (room._id !== roomId) {
        throw new ChatError('NOT_JOINED', 'Join this room before interacting with it.', 409)
      }
      return room
    }

    function handle(event, action, rateLimit, schedule = invoke => invoke()) {
      socket.on(event, (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : typeof payload === 'function' ? payload : undefined
        try {
          if (closing) return
          rateLimit()
          if (queued >= 32) {
            throw new ChatError('RATE_LIMITED', 'Too many pending events. Please try again shortly.', 429)
          }
        } catch (error) {
          errorAck(error, reply)
          return
        }
        queued += 1
        const operation = queue.then(() => schedule(async () => {
          if (!socket.connected) return
          const current = await accounts.authenticate(token)
          if (!socket.connected) return
          user = current.user
          const data = await action(payload)
          reply?.({ ok: true, data })
        })).catch(error => {
          errorAck(error, reply)
          if (error?.code === 'UNAUTHORIZED') socket.disconnect(true)
        }).finally(() => {
          queued -= 1
          pending.delete(operation)
        })
        queue = operation
        pending.add(operation)
      })
    }

    handle('room:join', async payload => {
      const { _id } = await rooms.requireRoom(payload?.roomId, user)
      const joined = { roomId: _id }
      if (payload.pendingClientMessageIds !== undefined) {
        joined.deletedMessages = await messages.pendingDeletions(_id, payload.pendingClientMessageIds, user)
      }
      if (!socket.connected || roomId === _id) return joined
      await leaveRoom()
      if (socket.connected) {
        await socket.join(chatChannel(_id))
        roomId = _id
      }
      return joined
    }, () => limitRoomChanges(socket.id), inWriteOrder)

    handle('room:leave', async payload => {
      const requestedRoom = parseRoomId(payload?.roomId)
      if (roomId === requestedRoom) await leaveRoom()
      return { roomId: requestedRoom }
    }, () => limitRoomChanges(socket.id))

    handle('message:send', async payload => {
      const room = await requireJoined(payload?.roomId)
      const { message, inserted } = await messages.saveMessage(room, user, payload)
      if (inserted) messageCreated(room, message)
      return { message }
    }, () => limitMessages(user.id), inWriteOrder)

    handle('typing:set', async payload => {
      const room = await requireJoined(payload?.roomId)
      if (typeof payload.isTyping !== 'boolean') throw invalidInput('Typing state must be a boolean.')
      if (typing || payload.isTyping) setTyping(payload.isTyping)
      return { roomId: room._id }
    }, () => limitTyping(socket.id))

    socket.on('disconnecting', () => {
      if (typing) setTyping(false)
    })
    socket.on('disconnect', () => {
      clearTimeout(expiresTimer)
      if (registeredPresence) presence.disconnected(user.id)
    })
  })

  return {
    notifications,
    stop() {
      closing = true
    },
    drain: () => Promise.all(pending),
  }
}

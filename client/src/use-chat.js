import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { io } from 'socket.io-client'
import { apiOrigin, isUnauthorized, readRoom, RelayError, request, saveRoom } from './api.js'
import {
  canReportReadPosition, chatReducer, createPendingMessage, initialChat, initialRoomCatalog, isDeletedAttempt,
  roomCatalogReducer, withoutDeletedQuote,
} from './chat-state.js'

const ackTimeout = 8_000
const pendingJoinLimit = 100

async function withAck(socket, event, payload) {
  const response = await socket.timeout(ackTimeout).emitWithAck(event, payload)
  if (!response?.ok) {
    const failure = response?.error
    const error = new RelayError(failure?.message || 'Relay could not complete the action.', failure?.code)
    if (failure?.deletion) error.deletion = failure.deletion
    throw error
  }
  return response.data
}

export async function joinWithPendingMessages({ roomId, outbox, requestJoin, isCurrent, onDeleted }) {
  const ids = outbox.filter((message) => message.roomId === roomId).map(({ clientMessageId }) => clientMessageId)
  if (!ids.length) {
    await requestJoin({ roomId })
    return
  }
  for (let offset = 0; offset < ids.length; offset += pendingJoinLimit) {
    const { deletedMessages = [] } = await requestJoin({
      roomId, pendingClientMessageIds: ids.slice(offset, offset + pendingJoinLimit),
    })
    if (!isCurrent()) return
    if (deletedMessages.length) onDeleted(deletedMessages)
  }
}

export function useChat({ token, user }, onExpired) {
  const [conversation, dispatch] = useReducer(chatReducer, initialChat)
  const [connection, setConnection] = useState('connecting')
  const [{ rooms, loading: roomsLoading, error: roomsError }, dispatchRooms] = useReducer(roomCatalogReducer, initialRoomCatalog)
  const [members, setMembers] = useState([])
  const [typing, setTyping] = useState([])
  const [membersError, setMembersError] = useState('')
  const [membersLoading, setMembersLoading] = useState(true)
  const controls = useRef(null)
  const readEnabled = useRef(true)
  const deletionSession = useRef(null)
  const pendingOutbox = useRef([])

  useLayoutEffect(() => {
    pendingOutbox.current = conversation.sessionToken === token ? conversation.outbox : []
  }, [conversation.outbox, conversation.sessionToken, token])

  useEffect(() => {
    if (deletionSession.current?.token !== token) {
      deletionSession.current = { token, messages: new Map() }
    }
    const deletedMessages = deletionSession.current.messages
    dispatch({ type: 'session:begin', token })
    const lifetime = new AbortController()
    const socket = io(apiOrigin || undefined, { autoConnect: false, auth: { token } })
    const typingTimers = new Map()
    const sending = new Set()
    const ownReads = new Map()
    const sendingReads = new Set()
    let active = { scope: { roomId: null, generation: 0 } }
    let presenceVersion = 0
    let roomsRequest = 0
    let membersRequest = 0
    const starMutations = new Map()
    let starChanges = null
    let roomRefreshTimer
    let roomRefreshPending = false
    let roomsAbort = null
    let readTimer
    let readCandidate
    let ownTypingTimer
    let lastTypingAt = 0

    const alive = () => !lifetime.signal.aborted
    const isCurrent = (view) => alive() && view === active
    const handleAuth = (error) => {
      if (alive() && isUnauthorized(error)) onExpired(token)
    }
    async function call(path, { signal = lifetime.signal, ...options } = {}) {
      try {
        return await request(path, { ...options, token, signal })
      } catch (error) {
        handleAuth(error)
        throw error
      }
    }

    function stopTyping() {
      clearTimeout(ownTypingTimer)
      if (lastTypingAt && socket.connected && active.joined) {
        socket.volatile.emit('typing:set', { roomId: active.scope.roomId, isTyping: false })
      }
      lastTypingAt = 0
    }

    function reportTyping() {
      if (!socket.connected || !active.joined) return
      if (Date.now() - lastTypingAt > 2_000) {
        socket.volatile.emit('typing:set', { roomId: active.scope.roomId, isTyping: true })
        lastTypingAt = Date.now()
      }
      clearTimeout(ownTypingTimer)
      ownTypingTimer = setTimeout(stopTyping, 1_400)
    }

    function clearTyping() {
      for (const timeout of typingTimers.values()) clearTimeout(timeout)
      typingTimers.clear()
      setTyping([])
    }

    function onTyping({ roomId, user: guest, isTyping }) {
      if (roomId !== active.scope.roomId || !active.joined || guest.id === user.id) return
      clearTimeout(typingTimers.get(guest.id))
      if (!isTyping) {
        typingTimers.delete(guest.id)
        setTyping((current) => current.filter(({ id }) => id !== guest.id))
        return
      }
      setTyping((current) => current.some(({ id }) => id === guest.id) ? current : [...current, guest])
      typingTimers.set(guest.id, setTimeout(() => {
        typingTimers.delete(guest.id)
        setTyping((current) => current.filter(({ id }) => id !== guest.id))
      }, 4_000))
    }

    function startRoom(roomId, action = 'room:begin') {
      stopTyping()
      clearTyping()
      active.abort?.abort()
      clearTimeout(readTimer)
      readTimer = undefined
      readCandidate = null
      active = {
        scope: { roomId, generation: active.scope.generation + 1 },
        abort: new AbortController(),
        joined: false,
        loading: false,
        nextCursor: null,
        messageUpdates: new Map(),
      }
      dispatch({ type: action, scope: active.scope })
      return active
    }

    async function loadHistory(view, older = false, beforeApply) {
      if (!view.joined || view.loading || (older && !view.nextCursor)) return
      const { roomId } = view.scope
      const params = new URLSearchParams({ limit: '50' })
      if (older) params.set('before', view.nextCursor)
      view.loading = true
      dispatch({ type: 'history:start', scope: view.scope, older })
      try {
        const { messages, nextCursor } = await call(
          `/rooms/${encodeURIComponent(roomId)}/messages?${params}`,
          { signal: view.abort.signal },
        )
        if (!isCurrent(view)) return
        beforeApply?.()
        view.nextCursor = nextCursor
        dispatch({ type: 'history:loaded', scope: view.scope, messages, nextCursor })
      } catch (error) {
        if (!isCurrent(view)) return
        dispatch({ type: 'history:failed', scope: view.scope, older, error: error.message })
      } finally {
        view.loading = false
      }
    }

    async function joinRoom(roomId) {
      const view = startRoom(roomId)
      if (!roomId || !socket.connected) return
      try {
        await joinWithPendingMessages({
          roomId,
          outbox: pendingOutbox.current,
          requestJoin: (payload) => withAck(socket, 'room:join', payload),
          isCurrent: () => isCurrent(view),
          onDeleted: applyDeletions,
        })
        if (!isCurrent(view)) return
        view.joined = true
        dispatch({ type: 'room:joined', scope: view.scope })
        void loadHistory(view)
      } catch (error) {
        if (!isCurrent(view)) return
        handleAuth(error)
        dispatch({
          type: 'room:failed',
          scope: view.scope,
          error: error instanceof RelayError ? error.message : 'The room did not respond. Try joining again.',
        })
      }
    }

    function selectRoom(roomId) {
      if (roomId === active.scope.roomId) return
      saveRoom(roomId, token)
      void joinRoom(roomId)
    }

    async function refreshRooms() {
      clearTimeout(roomRefreshTimer)
      roomRefreshTimer = undefined
      roomRefreshPending = false
      roomsAbort?.abort()
      const controller = new AbortController()
      roomsAbort = controller
      const revision = ++roomsRequest
      dispatchRooms({ type: 'rooms:requested', revision })
      try {
        const { rooms: available } = await call('/rooms', { signal: controller.signal })
        if (!alive() || revision !== roomsRequest) return
        dispatchRooms({ type: 'rooms:loaded', revision, rooms: available })
        if (!available.some(({ id }) => id === active.scope.roomId)) {
          const stored = readRoom(token)
          const initial = available.find(({ id }) => id === stored)
            || available.find(({ id }) => id === 'general')
            || available[0]
          if (initial) selectRoom(initial.id)
          else if (active.scope.roomId) {
            const { roomId } = active.scope
            selectRoom(null)
            if (socket.connected) void withAck(socket, 'room:leave', { roomId }).catch(handleAuth)
          }
        }
      } catch (error) {
        if (alive() && revision === roomsRequest) {
          dispatchRooms({ type: 'rooms:failed', revision, error: error.message })
        }
      } finally {
        if (roomsAbort === controller) {
          roomsAbort = null
          if (alive() && roomRefreshPending) scheduleRoomRefresh()
        }
      }
    }

    function scheduleRoomRefresh() {
      roomRefreshPending = true
      if (roomRefreshTimer !== undefined || roomsAbort) return
      roomRefreshTimer = setTimeout(refreshRooms, 180)
    }

    async function refreshMembers() {
      const current = ++membersRequest
      const revision = presenceVersion
      setMembersLoading(true)
      setMembersError('')
      try {
        const { members: roster } = await call('/members')
        if (alive() && current === membersRequest && revision === presenceVersion) setMembers(roster)
      } catch (error) {
        if (!alive() || current !== membersRequest || revision !== presenceVersion) return
        setMembersError(error.message)
      } finally {
        if (alive() && current === membersRequest) setMembersLoading(false)
      }
    }

    async function mutateRoom(path, options, select = false) {
      const startedAt = roomsRequest
      const { room } = await call(path, options)
      if (!alive()) return room
      dispatchRooms({ type: 'rooms:upserted', room, startedAt, revision: roomsRequest + 1 })
      if (select) selectRoom(room.id)
      void refreshRooms()
      return room
    }

    const roomPath = (roomId) => `/rooms/${encodeURIComponent(roomId)}`

    function applyMessageUpdate(message) {
      if (message.roomId !== active.scope.roomId) return
      const { messageUpdates, scope } = active
      if (messageUpdates.has(message.id)) messageUpdates.set(message.id, messageUpdates.get(message.id) + 1)
      dispatch({ type: 'message:updated', scope, message })
    }

    async function mutateMessage(messageId, action, body) {
      const view = active
      const revision = view.messageUpdates.get(messageId) || 0
      view.messageUpdates.set(messageId, revision)
      const { message } = await call(`/messages/${encodeURIComponent(messageId)}/${action}`, {
        method: 'PUT', body,
      })
      if (isCurrent(view) && view.messageUpdates.get(messageId) === revision) applyMessageUpdate(message)
      return deletedMessages.has(messageId) ? null : withoutDeletedQuote(message, deletedMessages)
    }

    function applyStar({ messageId, starred }) {
      starChanges?.set(messageId, starred)
      dispatch({ type: 'stars:changed', messageId, starred })
    }

    async function refreshStars() {
      const changes = new Map()
      starChanges = changes
      try {
        const { messageIds } = await call('/me/stars')
        if (!alive() || starChanges !== changes) return
        dispatch({ type: 'stars:loaded', messageIds, changes })
      } catch {
        // Existing stars stay visible until the next refresh can recover them.
      } finally {
        if (starChanges === changes) starChanges = null
      }
    }

    async function setStarred(messageId, starred) {
      const operation = {}
      starMutations.set(messageId, operation)
      try {
        const updated = await call(`/messages/${encodeURIComponent(messageId)}/star`, {
          method: 'PUT', body: { starred },
        })
        if (alive() && starMutations.get(messageId) === operation) applyStar(updated)
        return updated
      } finally {
        if (starMutations.get(messageId) === operation) starMutations.delete(messageId)
      }
    }

    function applyDeletions(deletions) {
      if (!alive()) return
      let changed = false
      for (const deletion of deletions) {
        const { messageId } = deletion
        if (deletedMessages.has(messageId)) continue
        deletedMessages.set(messageId, deletion)
        if (readCandidate?.messageId === messageId) {
          readCandidate = null
          scheduleReadPosition()
        }
        dispatch({ type: 'message:deleted', ...deletion })
        changed = true
      }
      if (!changed) return
      void refreshRooms()
      void refreshStars()
    }

    function applyDeletion(deletion) {
      applyDeletions([deletion])
    }

    async function deleteMessage(messageId) {
      const deleted = await call(`/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' })
      applyDeletion(deleted)
      return deleted
    }

    function applyRead(update) {
      if (update.roomId === active.scope.roomId && active.joined) {
        dispatch({ type: 'read:updated', ...update, scope: active.scope })
      }
      if (update.user.id !== user.id) return
      const previous = ownReads.get(update.roomId)
      if (!previous || update.lastReadMessageId > previous) {
        ownReads.set(update.roomId, update.lastReadMessageId)
        scheduleRoomRefresh()
      }
    }

    function canRead(candidate) {
      return alive() && socket.connected && canReportReadPosition({
        candidate,
        readEnabled: readEnabled.current,
        joinedRoomId: active.joined ? active.scope.roomId : null,
        lastReadMessageId: ownReads.get(candidate?.roomId),
        visibilityState: document.visibilityState,
        focused: document.hasFocus(),
      })
    }

    async function reportReadPosition() {
      readTimer = undefined
      const candidate = readCandidate
      if (!canRead(candidate) || sendingReads.has(candidate.roomId)) return
      const { roomId, messageId } = candidate
      sendingReads.add(roomId)
      let reported = false
      try {
        const update = await call(`${roomPath(roomId)}/read`, { body: { messageId } })
        if (alive()) applyRead(update)
        reported = true
      } catch {
        // A later focus event or a newer visible position can retry.
      } finally {
        sendingReads.delete(roomId)
        if (reported || candidate !== readCandidate) scheduleReadPosition()
      }
    }

    function scheduleReadPosition() {
      if (!canRead(readCandidate)) {
        clearTimeout(readTimer)
        readTimer = undefined
      } else if (readTimer === undefined && !sendingReads.has(readCandidate.roomId)) {
        readTimer = setTimeout(reportReadPosition, 160)
      }
    }

    function setReadEnabled(enabled) {
      readEnabled.current = enabled
      if (!enabled) {
        readCandidate = null
        clearTimeout(readTimer)
        readTimer = undefined
      }
    }

    function setReadPosition(roomId, messageId) {
      if (!readEnabled.current || !active.joined || roomId !== active.scope.roomId) return
      if (!messageId) readCandidate = null
      else if (readCandidate?.messageId !== messageId) readCandidate = { roomId, messageId }
      scheduleReadPosition()
    }

    async function deliver(message) {
      const { roomId, clientMessageId } = message
      if (!socket.connected || !active.joined || roomId !== active.scope.roomId || sending.has(clientMessageId)) return
      if (isDeletedAttempt(message, deletedMessages)) return
      const clean = withoutDeletedQuote(message, deletedMessages)
      stopTyping()
      sending.add(clientMessageId)
      dispatch({ type: 'outbox:sending', message: clean })
      try {
        const data = await withAck(socket, 'message:send', clean.payload)
        if (alive()) dispatch({ type: 'message:received', message: data.message })
      } catch (error) {
        if (!alive()) return
        handleAuth(error)
        if (error.code === 'MESSAGE_DELETED') {
          if (error.deletion) applyDeletion(error.deletion)
          else dispatch({ type: 'outbox:discarded', clientMessageId })
          return
        }
        dispatch({
          type: 'outbox:failed',
          clientMessageId,
          error: error instanceof RelayError ? error.message : 'Delivery could not be confirmed.',
        })
        if (error.code === 'NOT_JOINED' && active.scope.roomId === roomId) void joinRoom(roomId)
      } finally {
        sending.delete(clientMessageId)
      }
    }

    controls.current = {
      selectRoom,
      createRoom: (body) => mutateRoom('/rooms', { body }, true),
      createDirect: (userId) => mutateRoom('/direct', { body: { userId } }, true),
      updateRoom: (roomId, body) => mutateRoom(roomPath(roomId), { method: 'PATCH', body }),
      setRoomAdmin: (roomId, userId, admin) => mutateRoom(`${roomPath(roomId)}/admins`, {
        method: 'PUT', body: { userId, admin },
      }),
      setRoomMember: (roomId, userId, member) => mutateRoom(`${roomPath(roomId)}/members`, {
        method: 'PUT', body: { userId, member },
      }),
      findUsers: (query, signal) => call(`/users?${new URLSearchParams({ q: query })}`, { signal }),
      deleteMessage,
      react: (messageId, emoji, active) => mutateMessage(messageId, 'reaction', { emoji, active }),
      vote: (messageId, optionId) => mutateMessage(messageId, 'vote', { optionId }),
      setPinned: (messageId, pinned) => mutateMessage(messageId, 'pin', { pinned }),
      setStarred,
      setReadEnabled,
      setReadPosition,
      refreshRooms,
      refreshMembers,
      loadOlder: (beforeApply) => loadHistory(active, true, beforeApply),
      loadLatest: () => loadHistory(active),
      retryJoin: () => joinRoom(active.scope.roomId),
      reconnect: () => {
        setConnection('connecting')
        socket.connect()
      },
      send: (roomId, input) => {
        if (!socket.connected || !active.joined || roomId !== active.scope.roomId) return false
        if (deletedMessages.has(input?.replyToId)) input = { ...input, replyToId: undefined, replyTo: null }
        const message = createPendingMessage(roomId, crypto.randomUUID(), user, input, new Date().toISOString())
        if (!message) return false
        void deliver(message)
        return true
      },
      retrySend: deliver,
      reportTyping,
      stopTyping,
    }

    socket.on('connect', () => {
      setConnection('connected')
      if (active.scope.roomId) void joinRoom(active.scope.roomId)
      void refreshRooms()
      void refreshMembers()
      void refreshStars()
    })
    socket.on('disconnect', (reason) => {
      setConnection(socket.active ? 'reconnecting' : 'disconnected')
      startRoom(active.scope.roomId, 'room:suspend')
      if (reason === 'io server disconnect') void call('/me').catch(() => {})
    })
    socket.on('connect_error', (error) => {
      handleAuth(error.data || {})
      setConnection(socket.active ? 'reconnecting' : 'disconnected')
    })
    socket.on('room:created', scheduleRoomRefresh)
    socket.on('room:updated', scheduleRoomRefresh)
    socket.on('room:activity', scheduleRoomRefresh)
    socket.on('rooms:refresh', scheduleRoomRefresh)
    socket.on('read:updated', applyRead)
    socket.on('stars:changed', (update) => {
      starMutations.delete(update.messageId)
      applyStar(update)
    })
    socket.on('message:updated', ({ message }) => applyMessageUpdate(message))
    socket.on('message:deleted', applyDeletion)
    socket.on('presence:changed', ({ members: roster }) => {
      presenceVersion += 1
      setMembers(roster)
      setMembersError('')
      setMembersLoading(false)
    })
    socket.on('typing:changed', onTyping)
    socket.on('message:created', ({ message }) => dispatch({ type: 'message:received', message }))
    window.addEventListener('focus', scheduleReadPosition)
    window.addEventListener('blur', scheduleReadPosition)
    document.addEventListener('visibilitychange', scheduleReadPosition)
    socket.connect()
    void refreshRooms()
    void refreshMembers()

    return () => {
      lifetime.abort()
      active.abort?.abort()
      roomsAbort?.abort()
      clearTimeout(ownTypingTimer)
      clearTimeout(roomRefreshTimer)
      clearTimeout(readTimer)
      window.removeEventListener('focus', scheduleReadPosition)
      window.removeEventListener('blur', scheduleReadPosition)
      document.removeEventListener('visibilitychange', scheduleReadPosition)
      for (const timeout of typingTimers.values()) clearTimeout(timeout)
      controls.current = null
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [token, user, onExpired])

  return {
    user, conversation, connection, rooms, members, typing,
    starredIds: conversation.starredIds, deletedMessages: conversation.deletedMessages,
    roomsError, membersError, roomsLoading, membersLoading, controls,
  }
}

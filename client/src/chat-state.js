export const initialChat = {
  roomId: null,
  generation: 0,
  joined: false,
  joinError: '',
  messages: [],
  outbox: [],
  nextCursor: null,
  historyReady: false,
  loadingLatest: false,
  loadingOlder: false,
  historyError: null,
  historyUpdates: new Map(),
  latestMessageUpdates: new Map(),
  pinRevision: 0,
  readMarkers: new Map(),
  deletedMessages: new Map(),
  starredIds: [],
}

export function compareMessages(left, right) {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
}

function withReaders(message, markers, previous) {
  const readers = new Map(message.seenBy?.map((user) => [user.id, user]))
  for (const user of previous?.seenBy || []) {
    if (!readers.has(user.id)) readers.set(user.id, user)
  }
  for (const { user, lastReadMessageId } of markers.values()) {
    if (user.id !== message.sender.id && message.id <= lastReadMessageId) readers.set(user.id, user)
  }
  if (!readers.size && !message.seenBy) return message
  return { ...message, seenBy: [...readers.values()] }
}

export function mergePanelMessage(message, cached, conversation) {
  const snapshot = cached ? { ...message, ...cached, seenBy: message.seenBy } : message
  const markers = message.roomId === conversation.roomId ? conversation.readMarkers : initialChat.readMarkers
  return withReaders(snapshot, markers, cached)
}

export function withoutDeletedQuote(message, deletedMessages) {
  return deletedMessages.has(message.replyTo?.id) ? { ...message, replyTo: null } : message
}

function matchesAttempt(message, deletion) {
  return message.sender.id === deletion.senderId && message.clientMessageId === deletion.clientMessageId
}

export function isDeletedAttempt(message, deletedMessages) {
  for (const deletion of deletedMessages.values()) {
    if (matchesAttempt(message, deletion)) return true
  }
  return false
}

function deleteMessage(state, { roomId, messageId, clientMessageId, senderId }) {
  if (state.deletedMessages.has(messageId)) return state
  const deletion = { roomId, messageId, clientMessageId, senderId }
  const deletedMessages = new Map(state.deletedMessages).set(messageId, deletion)
  const clean = (message) => withoutDeletedQuote(message, deletedMessages)
  function cleanUpdates(updates) {
    return new Map([...updates].filter(([id]) => id !== messageId).map(([id, message]) => [id, clean(message)]))
  }
  return {
    ...state,
    deletedMessages,
    messages: state.messages.filter(({ id }) => id !== messageId).map(clean),
    outbox: state.outbox.filter((message) => !matchesAttempt(message, deletion)).map(clean),
    starredIds: state.starredIds.filter((id) => id !== messageId),
    historyUpdates: cleanUpdates(state.historyUpdates),
    latestMessageUpdates: cleanUpdates(state.latestMessageUpdates),
    pinRevision: state.pinRevision + Number(roomId === state.roomId),
  }
}

function acceptMessages(state, incoming, history = false) {
  const messages = new Map(state.messages.map((message) => [message.id, message]))
  const sent = new Set()
  for (const message of incoming) {
    sent.add(`${message.sender.id}:${message.clientMessageId}`)
    if (message.roomId !== state.roomId || state.deletedMessages.has(message.id)) continue
    const previous = messages.get(message.id)
    let canonical = message
    if (history && state.historyUpdates.has(message.id)) {
      canonical = { ...message, ...state.historyUpdates.get(message.id) }
    } else if (!history && previous) {
      canonical = { ...message, ...previous }
    }
    messages.set(message.id, withReaders(withoutDeletedQuote(canonical, state.deletedMessages), state.readMarkers, previous))
  }
  return {
    ...state,
    messages: [...messages.values()].sort(compareMessages),
    outbox: state.outbox.filter((message) => !sent.has(`${message.sender.id}:${message.clientMessageId}`)),
  }
}

function updateMessage(state, message) {
  if (message.roomId !== state.roomId || state.deletedMessages.has(message.id)) return state
  message = withoutDeletedQuote(message, state.deletedMessages)
  const historyUpdates = state.loadingLatest || state.loadingOlder
    ? new Map(state.historyUpdates).set(message.id, message)
    : state.historyUpdates
  const previous = state.messages.find(({ id }) => id === message.id) || state.latestMessageUpdates.get(message.id)
  const pinChanged = !previous || previous.pinned !== message.pinned
    || (message.pinned && previous.pinnedAt !== message.pinnedAt)
  return {
    ...state,
    historyUpdates,
    latestMessageUpdates: new Map(state.latestMessageUpdates).set(message.id, message),
    pinRevision: state.pinRevision + Number(pinChanged),
    messages: state.messages.map((previous) => previous.id === message.id
      ? withReaders({ ...previous, ...message }, state.readMarkers, previous)
      : previous),
  }
}

function updateReadMarker(state, { roomId, user, lastReadMessageId }) {
  if (roomId !== state.roomId) return state
  const previous = state.readMarkers.get(user.id)
  if (previous && previous.lastReadMessageId >= lastReadMessageId) return state
  const marker = { user, lastReadMessageId }
  const readMarkers = new Map(state.readMarkers).set(user.id, marker)
  return {
    ...state,
    readMarkers,
    messages: state.messages.map((message) => withReaders(message, readMarkers)),
  }
}

export function chatReducer(state, action) {
  if (action.type === 'session:begin') {
    return state.sessionToken === action.token ? state : { ...initialChat, sessionToken: action.token }
  }

  if (action.type === 'room:begin' || action.type === 'room:suspend') {
    const suspended = action.type === 'room:suspend'
    const current = suspended ? state : initialChat
    // A disconnection can hide deletion events. Keep the send payload intact for retries.
    const outbox = suspended ? state.outbox.map((message) => message.replyTo ? { ...message, replyTo: null } : message) : state.outbox
    return {
      ...current,
      ...action.scope,
      joined: false,
      joinError: '',
      nextCursor: null,
      loadingLatest: false,
      loadingOlder: false,
      historyError: null,
      historyUpdates: initialChat.historyUpdates,
      outbox,
      sessionToken: state.sessionToken,
      deletedMessages: state.deletedMessages,
      starredIds: state.starredIds,
    }
  }

  if (action.scope && (
    action.scope.roomId !== state.roomId || action.scope.generation !== state.generation
  )) return state

  switch (action.type) {
    case 'room:joined':
      return { ...state, joined: true, joinError: '' }
    case 'room:failed':
      return { ...state, joined: false, joinError: action.error }
    case 'history:start':
      return {
        ...state,
        historyError: null,
        historyUpdates: initialChat.historyUpdates,
        loadingOlder: action.older,
        loadingLatest: !action.older,
      }
    case 'history:loaded':
      return {
        ...acceptMessages(state, action.messages, true),
        historyUpdates: initialChat.historyUpdates,
        nextCursor: action.nextCursor,
        historyReady: true,
        loadingOlder: false,
        loadingLatest: false,
      }
    case 'history:failed':
      return {
        ...state,
        historyError: { text: action.error, older: action.older },
        historyUpdates: initialChat.historyUpdates,
        loadingOlder: false,
        loadingLatest: false,
      }
    case 'message:received':
      return acceptMessages(state, [action.message])
    case 'message:updated':
      return updateMessage(state, action.message)
    case 'message:deleted':
      return deleteMessage(state, action)
    case 'stars:changed': {
      const { messageId, starred } = action
      if (state.deletedMessages.has(messageId) || state.starredIds.includes(messageId) === starred) return state
      const starredIds = starred ? [...state.starredIds, messageId] : state.starredIds.filter((id) => id !== messageId)
      return { ...state, starredIds }
    }
    case 'stars:loaded': {
      const ids = new Set(action.messageIds)
      for (const [id, starred] of action.changes) {
        if (starred) ids.add(id)
        else ids.delete(id)
      }
      return { ...state, starredIds: [...ids].filter((id) => !state.deletedMessages.has(id)) }
    }
    case 'read:updated':
      return updateReadMarker(state, action)
    case 'outbox:sending':
      if (isDeletedAttempt(action.message, state.deletedMessages)) return state
      return {
        ...state,
        outbox: [
          ...state.outbox.filter(({ clientMessageId }) => clientMessageId !== action.message.clientMessageId),
          { ...withoutDeletedQuote(action.message, state.deletedMessages), status: 'sending', error: '' },
        ],
      }
    case 'outbox:discarded':
      return { ...state, outbox: state.outbox.filter(({ clientMessageId }) => clientMessageId !== action.clientMessageId) }
    case 'outbox:failed':
      return {
        ...state,
        outbox: state.outbox.map((message) => message.clientMessageId === action.clientMessageId
          ? { ...message, status: 'failed', error: action.error }
          : message),
      }
    default:
      return state
  }
}

export function directParticipant(room, userId) {
  if (room?.type !== 'direct') return null
  return room.participants?.find(({ id }) => id !== userId) || null
}

export function accountPresenceKey(members) {
  return members.filter((member) => member.username && !member.isGuest && member.online)
    .map(({ id }) => id).sort().join(',')
}

export const initialRoomCatalog = { rooms: [], revision: 0, loading: true, error: '' }

function sortRooms(rooms) {
  return [...rooms].sort((left, right) =>
    (left.createdAt || '').localeCompare(right.createdAt || '') || left.name.localeCompare(right.name),
  )
}

export function roomCatalogReducer(state, action) {
  if (action.type === 'rooms:requested') {
    return { ...state, revision: action.revision, loading: true, error: '' }
  }
  if (action.type === 'rooms:upserted') {
    if (action.startedAt !== state.revision) return state
    return {
      ...state,
      revision: action.revision,
      rooms: sortRooms([...state.rooms.filter(({ id }) => id !== action.room.id), action.room]),
    }
  }
  if (action.revision !== state.revision) return state
  if (action.type === 'rooms:loaded') {
    return { ...state, rooms: sortRooms(action.rooms), loading: false, error: '' }
  }
  if (action.type === 'rooms:failed') return { ...state, loading: false, error: action.error }
  return state
}

export function createPendingMessage(roomId, clientMessageId, sender, input, createdAt) {
  const details = typeof input === 'string' ? { text: input } : input
  const type = details?.type ?? 'text'
  const text = typeof details?.text === 'string' ? details.text.trim() : ''
  if (!details || !['text', 'poll', 'voice'].includes(type) || text.length > 2_000) return null

  const payload = { roomId, clientMessageId, type, text }
  if (details.replyToId) payload.replyToId = details.replyToId
  let poll = null
  if (type === 'text' && !text) return null
  if (type === 'poll') {
    const question = details.poll?.question?.trim()
    const options = details.poll?.options?.map((option) => option.trim())
    if (!question || question.length > 200 || !options || options.length < 2 || options.length > 6
      || options.some((option) => !option || option.length > 80)
      || new Set(options).size !== options.length) return null
    payload.text = question
    payload.poll = { question, options }
    poll = {
      question,
      options: options.map((option, index) => ({ id: `pending-${index}`, text: option, voterIds: [] })),
      totalVotes: 0,
    }
  }
  if (type === 'voice') {
    if (!details.voiceId) return null
    payload.voiceId = details.voiceId
  }

  return {
    id: `pending:${clientMessageId}`,
    roomId,
    clientMessageId,
    sender,
    type,
    text: payload.text,
    createdAt,
    payload,
    replyTo: details.replyTo ?? null,
    poll,
    voice: details.voice ?? null,
    reactions: [],
    pinned: false,
    seenBy: [],
  }
}

export function messagePayload(message) {
  return message.payload
}

export function canReportReadPosition({
  candidate, joinedRoomId, lastReadMessageId, visibilityState, focused, readEnabled = true,
}) {
  return Boolean(
    readEnabled && focused && visibilityState === 'visible'
    && candidate && candidate.roomId === joinedRoomId
    && /^[0-9a-f]{24}$/.test(candidate.messageId)
    && (!lastReadMessageId || candidate.messageId > lastReadMessageId),
  )
}

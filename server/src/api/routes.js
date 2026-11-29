import { Router, json, raw } from 'express'
import { ChatError, describeError, invalidInput, unauthorized } from '../services/errors.js'
import { createRateLimit } from '../services/rate-limit.js'
import { maxVoiceBytes } from '../services/voice.js'

function bearerToken(req, optional = false) {
  const header = req.get('Authorization')
  if (header === undefined && optional) return undefined
  const token = header?.match(/^Bearer ([^\s]+)$/i)?.[1]
  if (!token) throw unauthorized()
  return token
}

export function createApi({ chat, presence, ping, notifications, clientOrigins, logger }) {
  const { accounts, rooms, messages, voice, inWriteOrder } = chat
  const api = Router()
  const limitRequests = createRateLimit(300)
  const limitSessions = createRateLimit(20)
  const limitAccountAttempts = createRateLimit(12)
  const limitRooms = createRateLimit(20)
  const limitUploads = createRateLimit(30)
  const jsonBody = json({ limit: '16kb' })
  const ordered = handler => (req, res) => inWriteOrder(() => handler(req, res))
  const orderedWrite = handler => ordered(async (req, res) => {
    const { user } = await accounts.authenticate(bearerToken(req))
    return handler(req, res, user)
  })

  api.use((req, res, next) => {
    if (clientOrigins.length) res.vary('Origin')
    if (clientOrigins.includes(req.get('Origin'))) {
      res.set('Access-Control-Allow-Origin', req.get('Origin'))
      res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS')
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      if (req.method === 'OPTIONS') return res.sendStatus(204)
    }
    next()
  })

  api.get('/health', async (_req, res) => {
    try {
      await ping()
      res.json({ status: 'ok' })
    } catch {
      res.status(503).json({ error: { code: 'INTERNAL_ERROR', message: 'Database is unavailable.' } })
    }
  })

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    limitRequests(req.ip)
    next()
  })

  function limitByIp(limit) {
    return (req, _res, next) => {
      limit(req.ip)
      next()
    }
  }

  api.post('/sessions', limitByIp(limitSessions), jsonBody, async (req, res) => {
    res.status(201).json(await accounts.createSession(req.body))
  })

  const limitAuthentication = limitByIp(limitAccountAttempts)
  api.post('/auth/register', limitAuthentication, jsonBody, async (req, res) => {
    const { credentials, retiredSessionId } = await accounts.register(req.body, bearerToken(req, true))
    if (retiredSessionId) {
      notifications.disconnectSession(retiredSessionId)
      await accounts.revoke(retiredSessionId)
    }
    res.status(201).json(credentials)
  })

  api.post('/auth/login', limitAuthentication, jsonBody, async (req, res) => {
    res.json(await accounts.login(req.body))
  })

  api.use(async (req, _res, next) => {
    req.auth = await accounts.authenticate(bearerToken(req))
    req.user = req.auth.user
    next()
  })

  api.post('/rooms/:id/voice', async (req, _res, next) => {
    limitUploads(req.user.id)
    req.room = await rooms.requireRoom(req.params.id, req.user)
    req.voiceMetadata = voice.parseUpload(req.query, req.get('Content-Type'))
    next()
  }, raw({ type: () => true, limit: maxVoiceBytes, inflate: false }), orderedWrite(async (req, res, user) => {
    res.status(201).json({ voice: await voice.upload(req.room, user, req.voiceMetadata, req.body) })
  }))

  api.get('/voice/:id', ordered(async (req, res) => {
    const audio = await voice.download(req.params.id, req.user)
    res.set('Content-Type', audio.mimeType)
    res.set('X-Content-Type-Options', 'nosniff')
    res.send(audio.bytes)
  }))

  api.use(jsonBody)

  api.post('/auth/logout', async (req, res) => {
    const sessionId = await accounts.revoke(req.auth.sessionId)
    notifications.disconnectSession(sessionId)
    res.json({ ok: true })
  })

  api.get('/me', (req, res) => res.json({ user: req.user }))
  api.get('/users', async (req, res) => {
    res.json({ users: await accounts.directory(req.query.q, req.user, presence.onlineIds()) })
  })
  api.get('/rooms', ordered(async (req, res) => res.json({ rooms: await rooms.listRooms(req.user) })))
  api.get('/members', async (_req, res) => res.json({ members: await presence.members() }))

  api.post('/rooms', orderedWrite(async (req, res, user) => {
    limitRooms(user.id)
    const { room, announcement } = await rooms.createRoom(req.body, user)
    notifications.publicRoom('room:created', announcement)
    res.status(201).json({ room })
  }))

  function publicRoomChange(change) {
    return orderedWrite(async (req, res, user) => {
      const { room, announcement } = await change(req.params.id, req.body, user)
      notifications.publicRoom('room:updated', announcement)
      res.json({ room })
    })
  }

  api.patch('/rooms/:id', publicRoomChange(rooms.updateRoom))
  api.put('/rooms/:id/admins', publicRoomChange(rooms.setAdmin))
  api.put('/rooms/:id/members', publicRoomChange(rooms.setMember))

  api.post('/direct', orderedWrite(async (req, res, user) => {
    limitRooms(user.id)
    const { room, record, inserted } = await rooms.createDirect(req.body, user)
    if (inserted) notifications.directRoom(record)
    res.json({ room })
  }))

  api.get('/rooms/:id/messages', ordered(async (req, res) => {
    res.json(await messages.history(req.params.id, req.query, req.user))
  }))

  api.get('/rooms/:id/search', ordered(async (req, res) => {
    res.json(await messages.search(req.params.id, req.query, req.user))
  }))

  api.post('/rooms/:id/read', orderedWrite(async (req, res, user) => {
    const { room, receipt } = await rooms.markRead(req.params.id, req.body, user)
    notifications.read(room, receipt)
    res.json(receipt)
  }))

  api.delete('/messages/:id', orderedWrite(async (req, res, user) => {
    const { room, deletion } = await messages.remove(req.params.id, user)
    // The reservation already hides the message, even if reference cleanup needs a retry.
    notifications.messageDeleted(room, deletion)
    await messages.scrubReferences(deletion.messageId)
    res.json(deletion)
  }))

  for (const action of ['reaction', 'vote', 'pin']) {
    api.put(`/messages/:id/${action}`, orderedWrite(async (req, res, user) => {
      const { room, message } = await messages[action](req.params.id, req.body, user)
      notifications.messageUpdated(room, message)
      res.json({ message })
    }))
  }

  api.get('/rooms/:id/pins', ordered(async (req, res) => {
    res.json({ messages: await messages.listPins(req.params.id, req.user) })
  }))

  api.put('/messages/:id/star', orderedWrite(async (req, res, user) => {
    const change = await messages.star(req.params.id, req.body, user)
    notifications.star(user, change)
    res.json(change)
  }))

  api.get('/me/stars', ordered(async (req, res) => res.json({ messageIds: await messages.starIds(req.user) })))
  api.get('/stars', ordered(async (req, res) => res.json(await messages.listStars(req.query, req.user))))

  api.use((_req, _res, next) => {
    next(new ChatError('ROOM_NOT_FOUND', 'This API endpoint does not exist.', 404))
  })

  api.use((failure, _req, res, next) => {
    if (res.headersSent) return next(failure)
    let error = failure
    if (failure.type === 'entity.parse.failed' || failure instanceof URIError) {
      error = invalidInput('The request contains malformed input.')
    } else if (failure.type === 'entity.too.large' || failure.status === 415) {
      error = invalidInput('The request body is too large or uses an unsupported format.')
    }
    const response = describeError(error, logger)
    res.status(response.status).json({ error: response.error })
  })

  return api
}

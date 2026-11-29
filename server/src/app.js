import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { Server } from 'socket.io'
import { createApi } from './api/routes.js'
import { defaultMongoUri } from './config.js'
import { openDatabase } from './db/mongo.js'
import { createChatService } from './services/chat.js'
import { createPresence } from './services/presence.js'
import { registerChatSockets } from './sockets/chat-sockets.js'

const staticDirectory = fileURLToPath(new URL('../../client/dist', import.meta.url))

export async function createChatServer({
  mongoUri = defaultMongoUri,
  databaseName,
  clientOrigins = [],
  logger = console,
} = {}) {
  const database = await openDatabase(mongoUri, databaseName)
  const app = express()
  app.disable('x-powered-by')
  const http = createServer(app)
  const io = new Server(http, {
    cors: { origin: clientOrigins },
    maxHttpBufferSize: 24_000,
  })
  const chat = createChatService(database)
  const presence = createPresence({
    chat: chat.accounts,
    notify: members => io.emit('presence:changed', { members }),
    logger,
  })
  const sockets = registerChatSockets(io, { chat, presence, logger })

  app.use('/api', createApi({
    chat,
    presence,
    ping: database.ping,
    notifications: sockets.notifications,
    clientOrigins,
    logger,
  }))
  app.use(express.static(staticDirectory))
  app.get('/{*path}', (req, res, next) => {
    if (extname(req.path) || !req.accepts('html')) return next()
    res.sendFile(join(staticDirectory, 'index.html'), error => {
      if (error) next(error.status === 404 ? undefined : error)
    })
  })

  let closePromise
  return {
    async listen(port, host) {
      await new Promise((resolve, reject) => {
        http.once('error', reject)
        http.listen(port, host, () => {
          http.off('error', reject)
          resolve()
        })
      })
      return http.address()
    },

    close() {
      closePromise ??= (async () => {
        sockets.stop()
        presence.stopBroadcasts()
        try {
          await io.close()
          await Promise.all([sockets.drain(), presence.drain()])
        } finally {
          await database.close()
        }
      })()
      return closePromise
    },
  }
}

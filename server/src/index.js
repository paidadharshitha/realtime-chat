import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { createChatServer } from './app.js'
import { readConfig } from './config.js'

dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)), quiet: true })

let server
let stopping = false

async function shutdown() {
  if (stopping) return
  stopping = true
  try {
    await server.close()
  } catch (error) {
    console.error('Relay shutdown failed.', error)
    process.exitCode = 1
  }
}

try {
  const { host, port, mongoUri, clientOrigins } = readConfig()
  server = await createChatServer({ mongoUri, clientOrigins })
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  const address = await server.listen(port, host)
  console.log(`Relay listening on http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`)
} catch (error) {
  console.error('Relay could not start.', error.message)
  process.exitCode = 1
  if (server) await shutdown()
}

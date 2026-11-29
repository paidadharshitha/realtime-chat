export const defaultMongoUri = 'mongodb://127.0.0.1:27017/relay_chat'
const defaultOrigins = ['http://localhost:5178', 'http://127.0.0.1:5178']

export function readConfig(env = process.env) {
  const port = Number(env.PORT ?? 4100)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.')
  }
  return {
    port,
    host: env.HOST || '127.0.0.1',
    mongoUri: env.MONGODB_URI || defaultMongoUri,
    clientOrigins: env.CLIENT_ORIGIN === undefined
      ? defaultOrigins
      : env.CLIENT_ORIGIN.split(',').map(origin => origin.trim()).filter(Boolean),
  }
}

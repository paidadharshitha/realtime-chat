import { createAccounts } from './accounts.js'
import { createMessages } from './messages.js'
import { createRooms } from './rooms.js'
import { createVoice } from './voice.js'

export function createChatService(database) {
  const accounts = createAccounts(database)
  const rooms = createRooms(database)
  const voice = createVoice(database, rooms)
  const messages = createMessages(database, rooms, voice)
  let pending = Promise.resolve()

  // Keep cross-room stars, global sender retry IDs and socket publication in one order.
  function inWriteOrder(action) {
    const operation = pending.then(action)
    pending = operation.catch(() => {})
    return operation
  }

  return { accounts, rooms, messages, voice, inWriteOrder }
}

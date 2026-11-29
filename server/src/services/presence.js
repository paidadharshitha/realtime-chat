import { reportFailure } from './errors.js'

export function createPresence({ chat, notify, logger }) {
  const connections = new Map()
  const isOnline = id => connections.has(id)
  const members = () => chat.listMembers(isOnline)
  let updates = Promise.resolve()
  let closing = false

  function publish(lastDisconnect) {
    updates = updates.then(async () => {
      if (lastDisconnect) {
        await chat.markLastSeen(lastDisconnect.id, lastDisconnect.at)
      }
      if (!closing) notify(await members())
    }).catch(error => reportFailure(error, logger))
  }

  return {
    members,
    onlineIds: () => [...connections.keys()],

    connected(id) {
      const count = connections.get(id) ?? 0
      connections.set(id, count + 1)
      if (count === 0) publish()
    },

    disconnected(id) {
      const count = connections.get(id)
      if (count > 1) {
        connections.set(id, count - 1)
      } else if (count === 1) {
        connections.delete(id)
        publish({ id, at: new Date() })
      }
    },

    stopBroadcasts() {
      closing = true
    },

    drain: () => updates,
  }
}

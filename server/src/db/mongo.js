import { MongoClient } from 'mongodb'

export const sessionLifetimeMs = 30 * 24 * 60 * 60 * 1000
export const visibleMessages = { deletedAt: { $exists: false } }

export async function scrubMessageReferences({ messages, stars }, ids) {
  await messages.updateMany({ 'replyTo.id': { $in: ids.map(id => id.toHexString()) } }, [
    { $set: { replyToId: '$replyTo.id' } },
    { $unset: 'replyTo' },
  ])
  await stars.updateMany({ messageIds: { $in: ids } }, { $pull: { messageIds: { $in: ids } } })
}

async function scrubDeletedReferences(collections) {
  const reservations = collections.messages.find({ deletedAt: { $exists: true } }, { projection: { _id: 1 } })
  let ids = []
  for await (const { _id } of reservations) {
    ids.push(_id)
    if (ids.length === 250) {
      await scrubMessageReferences(collections, ids)
      ids = []
    }
  }
  if (ids.length) await scrubMessageReferences(collections, ids)
}

const seedRooms = [
  { _id: 'general', name: 'General', description: 'The main room for everyday conversation.' },
  { _id: 'introductions', name: 'Introductions', description: 'Say hello and tell us a little about yourself.' },
  { _id: 'random', name: 'Random', description: 'Off-topic conversations and anything in between.' },
]
const publicDefaults = { type: 'public', ownerId: null, adminIds: [], memberIds: [] }

async function dropIndexIfPresent(collection, name) {
  const indexes = await collection.indexes()
  if (indexes.some(index => index.name === name)) await collection.dropIndex(name)
}

export async function migrateLegacyGuests(users, sessions) {
  const expiresAt = new Date(Date.now() + sessionLifetimeMs)
  const batchSize = 250
  let legacyIndexRemoved = false

  async function migrateBatch(batch) {
    if (batch.length > 0) {
      await sessions.bulkWrite(batch.map(({ _id, tokenHash }) => ({
        updateOne: {
          filter: { _id: tokenHash, userId: _id, kind: 'guest' },
          update: { $setOnInsert: { expiresAt } },
          upsert: true,
        },
      })))
    }
    if (!legacyIndexRemoved) {
      await dropIndexIfPresent(users, 'tokenHash_1')
      legacyIndexRemoved = true
    }
    if (batch.length > 0) {
      await users.bulkWrite(batch.map(({ _id, tokenHash }) => ({
        updateOne: { filter: { _id, tokenHash }, update: { $unset: { tokenHash: '' } } },
      })))
    }
  }

  // Walk the stable ID index while rewriting tokenHash and removing its obsolete index.
  const legacyGuests = users.find({ tokenHash: { $type: 'string' } }, { projection: { tokenHash: 1 } })
    .hint({ _id: 1 }).sort({ _id: 1 }).batchSize(batchSize)
  let batch = []
  for await (const guest of legacyGuests) {
    batch.push(guest)
    if (batch.length === batchSize) {
      await migrateBatch(batch)
      batch = []
    }
  }
  await migrateBatch(batch)
}

export async function openDatabase(uri, databaseName) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 })
  try {
    await client.connect()
    const db = client.db(databaseName)
    const users = db.collection('users')
    const sessions = db.collection('sessions')
    const rooms = db.collection('rooms')
    const messages = db.collection('messages')
    const roomReads = db.collection('roomReads')
    const stars = db.collection('stars')
    const voiceUploads = db.collection('voiceUploads')

    await users.createIndex({ username: 1 }, {
      unique: true, partialFilterExpression: { username: { $type: 'string' } },
    })
    await migrateLegacyGuests(users, sessions)

    const createdAt = new Date()
    await rooms.bulkWrite(seedRooms.map(room => ({
      updateOne: {
        filter: { _id: room._id },
        update: { $setOnInsert: { ...room, ...publicDefaults, nameKey: room.name.toLowerCase(), createdAt } },
        upsert: true,
      },
    })))
    await rooms.updateMany({ type: { $exists: false } }, { $set: publicDefaults })
    await rooms.updateMany({ type: 'public', ownerId: { $type: 'string' }, memberIds: { $exists: false } }, [{
      $set: { memberIds: { $concatArrays: [['$ownerId'], { $ifNull: ['$adminIds', []] }] } },
    }])
    // Install the scoped constraint before removing the legacy all-room index.
    await rooms.createIndex({ nameKey: 1 }, {
      name: 'public_room_names', unique: true, partialFilterExpression: { type: 'public' },
    })
    await dropIndexIfPresent(rooms, 'nameKey_1')

    await Promise.all([
      sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      rooms.createIndex({ pairKey: 1 }, {
        unique: true, partialFilterExpression: { type: 'direct' },
      }),
      rooms.createIndex({ type: 1, participantIds: 1 }),
      messages.createIndex({ 'sender.id': 1, clientMessageId: 1 }, { unique: true }),
      messages.createIndex({ roomId: 1, createdAt: -1, _id: -1 }),
      messages.createIndex({ roomId: 1, _id: 1 }),
      messages.createIndex({ roomId: 1, pinnedAt: -1 }, { sparse: true }),
      messages.createIndex({ deletedAt: 1 }, { sparse: true }),
      messages.createIndex({ 'replyTo.id': 1 }, { sparse: true }),
      stars.createIndex({ messageIds: 1 }),
      messages.createIndex({ 'voice.id': 1 }, { unique: true, sparse: true }),
      messages.createIndex({ roomId: 1, 'sender.id': 1, 'voice.uploadId': 1 }, {
        unique: true, partialFilterExpression: { 'voice.uploadId': { $type: 'string' } },
      }),
      roomReads.createIndex({ roomId: 1, userId: 1 }, { unique: true }),
      roomReads.createIndex({ roomId: 1, lastReadMessageId: 1 }),
      voiceUploads.createIndex({ roomId: 1, senderId: 1, uploadId: 1 }, { unique: true }),
      voiceUploads.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ])

    await scrubDeletedReferences({ messages, stars })

    return {
      users, sessions, rooms, messages, roomReads, stars, voiceUploads,
      ping: () => db.command({ ping: 1 }, { timeoutMS: 2000 }),
      close: () => client.close(),
    }
  } catch (error) {
    await client.close()
    throw error
  }
}

export function isDuplicateKey(error) {
  return error?.code === 11000
}

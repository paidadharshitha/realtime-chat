import { ObjectId } from 'mongodb'
import { isDuplicateKey, scrubMessageReferences, visibleMessages } from '../db/mongo.js'
import { userView } from './accounts.js'
import { ChatError, forbidden, invalidInput } from './errors.js'
import {
  beforeFilter,
  booleanField,
  encodeCursor,
  escapeRegex,
  parseClientMessageId,
  parseLimit,
  parseObjectId,
  textField,
} from './validation.js'
import { voiceView } from './voice.js'

const emojis = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🔥']
const mediaProjection = { 'voice.bytes': 0, 'voice.checksum': 0, 'voice.uploadId': 0 }
const newestFirst = { createdAt: -1, _id: -1 }
const maxStars = 500

function parseMessage(input) {
  const type = input?.type === undefined ? 'text' : input.type
  const replyId = input?.replyToId === undefined ? null : parseObjectId(input.replyToId, 'reply').toHexString()
  if (type === 'text') {
    return { type, replyId, text: textField(input.text, 'Message', 1, 2000) }
  }
  if (type === 'poll') {
    const question = textField(input.poll?.question, 'Poll question', 1, 200)
    const rawOptions = input.poll?.options
    if (!Array.isArray(rawOptions) || rawOptions.length < 2 || rawOptions.length > 6) {
      throw invalidInput('A poll needs 2–6 options.')
    }
    const options = rawOptions.map(option => textField(option, 'Poll option', 1, 80))
    if (new Set(options).size !== options.length) throw invalidInput('Poll options must be distinct.')
    return { type, replyId, text: question, options }
  }
  if (type === 'voice') {
    const text = textField(input.text === undefined ? '' : input.text, 'Message', 0, 2000)
    const voiceId = parseObjectId(input.voiceId, 'voice').toHexString()
    return { type, replyId, text, voiceId }
  }
  throw invalidInput('Choose a text, poll or voice message.')
}

function samePayload(record, input, roomId) {
  return record.roomId === roomId && (record.type ?? 'text') === input.type &&
    record.text === input.text && (record.replyToId ?? record.replyTo?.id ?? null) === input.replyId &&
    record.voice?.id === input.voiceId &&
    JSON.stringify(record.poll?.options.map(option => option.text)) === JSON.stringify(input.options)
}

function retryConflict() {
  return new ChatError('CONFLICT', 'That message ID was already used for a different message.', 409)
}

function messageMissing() {
  return new ChatError('MESSAGE_NOT_FOUND', 'That message is unavailable.', 404)
}

function deletionView(record) {
  return {
    roomId: record.roomId, messageId: record._id.toHexString(),
    clientMessageId: record.clientMessageId, senderId: record.sender.id,
  }
}

function deletedRetry(record) {
  const error = new ChatError('MESSAGE_DELETED', 'This message was deleted.', 410)
  error.deletion = deletionView(record)
  return error
}

function messageView(record, seenBy, replyTo = record.replyTo ?? null) {
  const { _id, roomId, sender, clientMessageId, text, createdAt, voice, poll } = record
  return {
    id: _id.toHexString(), roomId, sender, clientMessageId, text, createdAt: createdAt.toISOString(),
    type: record.type ?? 'text',
    replyTo,
    reactions: emojis.flatMap(emoji => {
      const userIds = record.reactions?.[emoji]
      return userIds?.length ? [{ emoji, userIds }] : []
    }),
    pinned: Boolean(record.pinnedAt),
    pinnedBy: record.pinnedBy ?? null,
    pinnedAt: record.pinnedAt?.toISOString() ?? null,
    seenBy,
    poll: poll ? {
      ...poll,
      totalVotes: poll.options.reduce((sum, option) => sum + option.voterIds.length, 0),
    } : null,
    voice: voice ? voiceView(voice) : null,
  }
}

export function createMessages({ messages, roomReads, users, stars }, rooms, voice) {
  const messageOptions = { projection: mediaProjection }

  async function hydrate(records) {
    if (records.length === 0) return []
    const firstByRoom = new Map()
    const quoteIds = new Set()
    for (const record of records) {
      if (record.replyTo) quoteIds.add(record.replyTo.id)
      const first = firstByRoom.get(record.roomId)
      if (!first || record._id.toHexString() < first.toHexString()) firstByRoom.set(record.roomId, record._id)
    }
    // A durable reservation hides quotes even if the secondary scrub is interrupted.
    const quoteSources = quoteIds.size === 0 ? [] : await messages.find({
      _id: { $in: [...quoteIds].map(id => new ObjectId(id)) }, ...visibleMessages,
    }, { projection: { roomId: 1 } }).toArray()
    const quoteRooms = new Map(quoteSources.map(source => [source._id.toHexString(), source.roomId]))
    const markers = await roomReads.find({
      $or: Array.from(firstByRoom, ([roomId, _id]) => ({ roomId, lastReadMessageId: { $gte: _id } })),
    }).sort({ userId: 1 }).toArray()
    const readers = new Set(markers.map(marker => marker.userId))
    const accounts = readers.size === 0 ? [] : await users.find(
      { _id: { $in: Array.from(readers, id => new ObjectId(id)) } },
      { projection: { displayName: 1, username: 1 } },
    ).toArray()
    const people = new Map(accounts.map(account => [account._id.toHexString(), userView(account)]))
    const seenByRoom = new Map()
    for (const marker of markers) {
      const person = people.get(marker.userId)
      if (!person) continue
      if (!seenByRoom.has(marker.roomId)) seenByRoom.set(marker.roomId, [])
      seenByRoom.get(marker.roomId).push({ person, readThrough: marker.lastReadMessageId.toHexString() })
    }
    return records.map(record => {
      const seenBy = (seenByRoom.get(record.roomId) ?? [])
        .filter(({ person, readThrough }) => person.id !== record.sender.id && readThrough >= record._id.toHexString())
        .map(({ person }) => person)
      const quote = record.replyTo && quoteRooms.get(record.replyTo.id) === record.roomId ? record.replyTo : null
      return messageView(record, seenBy, quote)
    })
  }

  async function view(record) {
    const [message] = await hydrate([record])
    return message
  }

  async function pagedMessages(filter, query, { ascending = false, defaultLimit = 50, maxLimit = 100 } = {}) {
    const limit = parseLimit(query.limit, defaultLimit, maxLimit)
    const records = await messages.find({ ...filter, ...visibleMessages, ...beforeFilter(query.before) }, messageOptions)
      .sort(newestFirst).limit(limit + 1).toArray()
    const page = records.slice(0, limit)
    const nextCursor = records.length > limit ? encodeCursor(page.at(-1)) : null
    return { messages: await hydrate(ascending ? page.reverse() : page), nextCursor }
  }

  async function requireMessage(id, user) {
    const _id = parseObjectId(id, 'message')
    const record = await messages.findOne({ _id, ...visibleMessages }, messageOptions)
    if (!record) throw messageMissing()
    const room = await rooms.requireRoom(record.roomId, user)
    return { record, room }
  }

  async function modifyMessage(record, update) {
    const changed = await messages.findOneAndUpdate(
      { _id: record._id, ...visibleMessages }, update, { ...messageOptions, returnDocument: 'after' },
    )
    if (!changed) throw messageMissing()
    return view(changed)
  }

  return {
    async history(roomId, query, user) {
      const { _id } = await rooms.requireRoom(roomId, user)
      return pagedMessages({ roomId: _id }, query, { ascending: true })
    },

    async search(roomId, query, user) {
      const { _id } = await rooms.requireRoom(roomId, user)
      const text = textField(query.q, 'Search', 1, 100)
      return pagedMessages(
        { roomId: _id, text: new RegExp(escapeRegex(text), 'i') },
        query,
        { defaultLimit: 25, maxLimit: 50 },
      )
    },

    async saveMessage(room, sender, payload) {
      const clientMessageId = parseClientMessageId(payload?.clientMessageId)
      const roomId = room._id
      const filter = { 'sender.id': sender.id, clientMessageId }
      async function findRetry() {
        const existing = await messages.findOne(filter, messageOptions)
        if (existing?.deletedAt) throw deletedRetry(existing)
        return existing
      }
      async function retry(existing, input) {
        if (!samePayload(existing, input, roomId)) throw retryConflict()
        return { message: await view(existing), inserted: false }
      }
      const previous = await findRetry()
      const input = parseMessage(payload)
      if (previous) return retry(previous, input)

      const { type, text } = input
      const record = { roomId, sender, clientMessageId, type, text }
      if (input.replyId) {
        const reply = await messages.findOne({ _id: new ObjectId(input.replyId), roomId }, {
          projection: { text: 1, 'sender.id': 1, 'sender.displayName': 1, type: 1, deletedAt: 1 },
        })
        if (!reply) throw invalidInput('Reply to a message in this conversation.')
        record.replyToId = input.replyId
        if (!reply.deletedAt) {
          record.replyTo = { id: input.replyId, sender: reply.sender, text: reply.text, type: reply.type ?? 'text' }
        }
      }
      if (type === 'poll') {
        record.poll = {
          question: text, options: input.options.map((option, index) => ({
            id: String(index), text: option, voterIds: [],
          })),
        }
      }
      try {
        if (type === 'voice') record.voice = await voice.forMessage(input.voiceId, roomId, sender)
        record._id = new ObjectId()
        record.createdAt = new Date()
        await messages.insertOne(record)
      } catch (error) {
        if (!isDuplicateKey(error) && error?.code !== 'CONFLICT') throw error
        const existing = await findRetry()
        if (existing) return retry(existing, input)
        if (isDuplicateKey(error) && type === 'voice') {
          throw new ChatError('CONFLICT', 'That recording is already attached to a message.', 409)
        }
        throw error
      }
      return { message: messageView(record, []), inserted: true }
    },

    async pendingDeletions(roomId, pendingIds, user) {
      if (!Array.isArray(pendingIds) || pendingIds.length > 100) {
        throw invalidInput('Provide up to 100 pending client message IDs.')
      }
      if (!pendingIds.length) return []
      const ids = [...new Set(pendingIds.map(parseClientMessageId))]
      const found = await messages.find({
        roomId, 'sender.id': user.id, clientMessageId: { $in: ids }, deletedAt: { $exists: true },
      }, { projection: { roomId: 1, 'sender.id': 1, clientMessageId: 1 } }).toArray()
      return found.map(deletionView)
    },

    async remove(id, user) {
      const _id = parseObjectId(id, 'message')
      const record = await messages.findOne({ _id }, {
        projection: { roomId: 1, 'sender.id': 1, clientMessageId: 1, createdAt: 1, deletedAt: 1, 'voice.id': 1 },
      })
      if (!record) throw messageMissing()
      const room = await rooms.requireRoom(record.roomId, user)
      if (record.sender.id !== user.id) throw forbidden('Only the sender can delete this message.')
      if (!record.deletedAt) {
        // Remove the staging copy first so download cannot fall back to it after replacement.
        if (record.voice) await voice.removeUpload(record.voice.id, record.roomId, user.id)
        await messages.replaceOne({ _id, ...visibleMessages }, {
          _id, roomId: record.roomId, sender: { id: user.id }, clientMessageId: record.clientMessageId,
          createdAt: record.createdAt, deletedAt: new Date(),
        })
      }
      return { room, deletion: deletionView(record) }
    },

    scrubReferences(id) {
      return scrubMessageReferences({ messages, stars }, [new ObjectId(id)])
    },

    async reaction(id, input, user) {
      const { record, room } = await requireMessage(id, user)
      const emoji = input?.emoji
      if (!emojis.includes(emoji)) throw invalidInput('Choose an available reaction.')
      const active = booleanField(input.active, 'Reaction')
      const update = { [active ? '$addToSet' : '$pull']: { [`reactions.${emoji}`]: user.id } }
      return { room, message: await modifyMessage(record, update) }
    },

    async vote(id, input, user) {
      const { record, room } = await requireMessage(id, user)
      const optionId = input?.optionId
      if (!record.poll?.options.some(option => option.id === optionId)) throw invalidInput('Choose a valid poll option.')
      const votersWithoutActor = { $setDifference: ['$$option.voterIds', [user.id]] }
      const update = [{
        $set: {
          'poll.options': {
            $map: {
              input: '$poll.options', as: 'option',
              in: {
                $mergeObjects: ['$$option', {
                  voterIds: {
                    $cond: [
                      { $eq: ['$$option.id', optionId] },
                      { $concatArrays: [votersWithoutActor, [user.id]] },
                      votersWithoutActor,
                    ],
                  },
                }],
              },
            },
          },
        },
      }]
      return { room, message: await modifyMessage(record, update) }
    },

    async pin(id, input, user) {
      const { record, room } = await requireMessage(id, user)
      const pinned = booleanField(input?.pinned, 'Pinned')
      const update = pinned
        ? [{ $set: { pinnedAt: { $ifNull: ['$pinnedAt', '$$NOW'] }, pinnedBy: { $ifNull: ['$pinnedBy', { $literal: user }] } } }]
        : { $unset: { pinnedAt: '', pinnedBy: '' } }
      return { room, message: await modifyMessage(record, update) }
    },

    async listPins(roomId, user) {
      const { _id } = await rooms.requireRoom(roomId, user)
      const records = await messages.find({ roomId: _id, ...visibleMessages, pinnedAt: { $exists: true } }, messageOptions)
        .sort({ pinnedAt: -1, _id: -1 }).limit(100).toArray()
      return hydrate(records)
    },

    async star(id, input, user) {
      const { record } = await requireMessage(id, user)
      const starred = booleanField(input?.starred, 'Starred')
      const filter = { _id: user.id }
      if (!starred) {
        await stars.updateOne(filter, { $pull: { messageIds: record._id } })
        return { messageId: id, starred }
      }
      const existing = { $ifNull: ['$messageIds', []] }
      const update = [{
        $set: {
          messageIds: {
            $cond: [
              { $lt: [{ $size: existing }, maxStars] },
              { $setUnion: [existing, [record._id]] },
              existing,
            ],
          },
        },
      }]
      let current
      try {
        current = await stars.findOneAndUpdate(filter, update, { upsert: true, returnDocument: 'after' })
      } catch (error) {
        if (!isDuplicateKey(error)) throw error
        current = await stars.findOneAndUpdate(filter, update, { returnDocument: 'after' })
      }
      if (!current.messageIds.some(messageId => messageId.equals(record._id))) {
        throw new ChatError('CONFLICT', 'You can save up to 500 starred messages.', 409)
      }
      return { messageId: id, starred }
    },

    async starIds(user) {
      const record = await stars.findOne({ _id: user.id })
      const ids = record?.messageIds ?? []
      const activeIds = await messages.distinct('_id', { _id: { $in: ids }, ...visibleMessages })
      const active = new Set(activeIds.map(id => id.toHexString()))
      return ids.map(id => id.toHexString()).filter(id => active.has(id))
    },

    async listStars(query, user) {
      const saved = await stars.findOne({ _id: user.id })
      const ids = saved?.messageIds ?? []
      const referencedRooms = await messages.distinct('roomId', { _id: { $in: ids }, ...visibleMessages })
      const visibleRooms = await rooms.summarizeRooms(referencedRooms, user)
      const page = await pagedMessages({ _id: { $in: ids }, roomId: { $in: [...visibleRooms.keys()] } }, query)
      return {
        ...page,
        messages: page.messages.map(message => ({ ...message, room: visibleRooms.get(message.roomId) })),
      }
    },
  }
}

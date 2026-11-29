import { ObjectId } from 'mongodb'
import { isDuplicateKey, visibleMessages } from '../db/mongo.js'
import { requireAccount, userView } from './accounts.js'
import { ChatError, forbidden, invalidInput } from './errors.js'
import { booleanField, parseObjectId, parseRoomId, textField } from './validation.js'

const userFields = { displayName: 1, username: 1 }
const newestMessage = { createdAt: -1, _id: -1 }
const maxMembers = 200
const sharedEditable = room => room.type === 'public' && room._id === 'general'

function accessibleRooms(user) {
  if (user.isGuest) return { type: 'public' }
  return { $or: [{ type: 'public' }, { type: 'direct', participantIds: user.id }] }
}

export function mayAccess(room, user) {
  return room.type === 'public' || (room.type === 'direct' && !user.isGuest && room.participantIds.includes(user.id))
}

function memberIds(room) {
  if (sharedEditable(room) || room.type !== 'public' || !room.ownerId) return []
  return [...new Set([room.ownerId, ...(room.memberIds ?? []), ...room.adminIds])]
}

function mayManageMembers(room, user) {
  return !user.isGuest && room.type === 'public' && !sharedEditable(room) && Boolean(room.ownerId) &&
    (room.ownerId === user.id || room.adminIds.includes(user.id))
}

function publicRoomView(room) {
  const { _id, name, description, createdAt, type, ownerId, adminIds } = room
  return {
    id: _id, name, description, createdAt: createdAt.toISOString(), type, ownerId, adminIds,
    participants: [], memberIds: memberIds(room), sharedEditable: sharedEditable(room),
  }
}

function checkCapacity(ids) {
  if (ids.length > maxMembers) throw new ChatError('CONFLICT', 'A public room can have up to 200 members.', 409)
}

function manageDenied() {
  return forbidden('You do not have permission to change this room.')
}

function roomInput(input, creating = false) {
  const name = textField(input?.name, 'Room name', 2, 40)
  const description = textField(creating && input?.description === undefined ? '' : input?.description, 'Description', 0, 160)
  return { name, description, nameKey: name.toLowerCase() }
}

function rethrowRoomConflict(error) {
  if (!isDuplicateKey(error)) throw error
  throw new ChatError('CONFLICT', 'A room with that name already exists.', 409)
}

export function createRooms({ users, rooms, messages, roomReads }) {
  async function requireRoom(value, user) {
    const _id = parseRoomId(value)
    const room = await rooms.findOne({ _id })
    if (!room) throw new ChatError('ROOM_NOT_FOUND', 'That room does not exist.', 404)
    if (!mayAccess(room, user)) throw forbidden()
    return room
  }

  async function listPeople(ids) {
    if (ids.length === 0) return new Map()
    const records = await users.find(
      { _id: { $in: [...new Set(ids)].map(id => new ObjectId(id)) } },
      { projection: userFields },
    ).toArray()
    return new Map(records.map(record => [record._id.toHexString(), userView(record)]))
  }

  async function requireRegisteredAccounts(ids) {
    const count = await users.countDocuments({
      _id: { $in: ids.map(id => new ObjectId(id)) }, username: { $type: 'string' },
    })
    if (count !== ids.length) throw invalidInput('Select registered accounts.')
  }

  function roomName(room, user, participants) {
    if (room.type === 'public') return room.name
    return participants.get(room.participantIds.find(id => id !== user.id))?.displayName ?? 'Direct chat'
  }

  async function hydrateRooms(user, filter = {}) {
    const records = await rooms.aggregate([
      { $match: { ...filter, ...accessibleRooms(user) } },
      { $sort: { createdAt: 1, _id: 1 } },
      {
        $lookup: {
          from: 'roomReads', localField: '_id', foreignField: 'roomId',
          pipeline: [{ $match: { userId: user.id } }, { $project: { _id: 0, lastReadMessageId: 1 } }],
          as: 'marker',
        },
      },
      {
        $lookup: {
          from: 'messages', localField: '_id', foreignField: 'roomId',
          let: { marker: { $ifNull: [{ $first: '$marker.lastReadMessageId' }, null] } },
          pipeline: [
            { $match: { ...visibleMessages, 'sender.id': { $ne: user.id }, $expr: { $gt: ['$_id', '$$marker'] } } },
            { $count: 'count' },
          ],
          as: 'unread',
        },
      },
      {
        $lookup: {
          from: 'messages', localField: '_id', foreignField: 'roomId',
          pipeline: [
            { $match: visibleMessages }, { $sort: newestMessage }, { $limit: 1 },
            { $project: { createdAt: 1, text: 1, type: 1 } },
          ],
          as: 'latest',
        },
      },
    ]).toArray()
    const people = await listPeople(records.flatMap(room => [...(room.participantIds ?? []), ...memberIds(room)]))
    return records.map(record => {
      const summary = publicRoomView(record)
      const isOwner = !user.isGuest && record.ownerId === user.id
      const canManageMembers = mayManageMembers(record, user)
      const last = record.latest[0]
      return {
        ...summary,
        name: roomName(record, user, people),
        participants: (record.participantIds ?? []).map(id => people.get(id)).filter(Boolean),
        members: summary.memberIds.map(id => people.get(id)).filter(Boolean),
        canManage: canManageMembers || summary.sharedEditable,
        canManageMembers,
        isOwner,
        unreadCount: record.unread[0]?.count ?? 0,
        lastMessageAt: last?.createdAt.toISOString() ?? null,
        lastMessagePreview: last?.type === 'voice' ? last.text || 'Voice message' : last?.text.slice(0, 160) ?? '',
      }
    })
  }

  async function describeRoom(room, user) {
    const [dto] = await hydrateRooms(user, { _id: room._id })
    if (!dto) throw forbidden()
    return dto
  }

  async function describePublicChange(record, user) {
    const room = await describeRoom(record, user)
    return { room, announcement: { ...publicRoomView(record), members: room.members } }
  }

  return {
    requireRoom,

    listRooms: hydrateRooms,

    async summarizeRooms(ids, user) {
      const records = await rooms.find({ _id: { $in: ids }, ...accessibleRooms(user) }).toArray()
      const participants = await listPeople(records.flatMap(room => room.participantIds ?? []))
      return new Map(records.map(room => [
        room._id, { id: room._id, name: roomName(room, user, participants), type: room.type },
      ]))
    },

    async createRoom(input, user) {
      requireAccount(user)
      const details = roomInput(input, true)
      const selected = input.memberIds === undefined ? [] : input.memberIds
      if (!Array.isArray(selected)) throw invalidInput('Select a list of registered accounts.')
      const ids = [...new Set([user.id, ...selected.map(id => parseObjectId(id, 'user').toHexString())])]
      if (ids.length > maxMembers) throw invalidInput('A public room can have up to 200 members.')
      await requireRegisteredAccounts(ids)
      const record = {
        _id: new ObjectId().toHexString(), ...details, type: 'public',
        ownerId: user.id, adminIds: [], memberIds: ids, createdAt: new Date(),
      }
      try {
        await rooms.insertOne(record)
      } catch (error) {
        rethrowRoomConflict(error)
      }
      return describePublicChange(record, user)
    },

    async updateRoom(roomId, input, user) {
      const room = await requireRoom(roomId, user)
      const shared = sharedEditable(room)
      if (!shared && !mayManageMembers(room, user)) throw manageDenied()
      const changes = roomInput(input)
      const filter = { _id: room._id, type: 'public' }
      if (!shared) filter.$or = [{ ownerId: user.id }, { adminIds: user.id }]
      let record
      try {
        record = await rooms.findOneAndUpdate(
          filter, { $set: changes }, { returnDocument: 'after' },
        )
      } catch (error) {
        rethrowRoomConflict(error)
      }
      if (!record) throw manageDenied()
      return describePublicChange(record, user)
    },

    async setAdmin(roomId, input, user) {
      const room = await requireRoom(roomId, user)
      if (!mayManageMembers(room, user) || room.ownerId !== user.id) throw manageDenied()
      const userId = parseObjectId(input?.userId, 'user').toHexString()
      const admin = booleanField(input?.admin, 'Admin')
      if (userId === room.ownerId) {
        if (!admin) throw invalidInput('The room owner cannot be removed.')
        return describePublicChange(room, user)
      }
      await requireRegisteredAccounts([userId])
      const ids = memberIds(room)
      if (admin && !ids.includes(userId)) ids.push(userId)
      checkCapacity(ids)
      const adminIds = admin ? [...new Set([...room.adminIds, userId])] : room.adminIds.filter(id => id !== userId)
      const record = await rooms.findOneAndUpdate(
        { _id: room._id, ownerId: user.id, type: 'public' },
        { $set: { adminIds, memberIds: ids } },
        { returnDocument: 'after' },
      )
      if (!record) throw manageDenied()
      return describePublicChange(record, user)
    },

    async setMember(roomId, input, user) {
      const room = await requireRoom(roomId, user)
      if (!mayManageMembers(room, user)) throw manageDenied()
      const userId = parseObjectId(input?.userId, 'user').toHexString()
      const member = booleanField(input?.member, 'Member')
      await requireRegisteredAccounts([userId])
      if (!member && (room.ownerId === userId || room.adminIds.includes(userId))) {
        throw invalidInput('The room owner and administrators must remain members.')
      }
      const existing = memberIds(room)
      const ids = member ? [...new Set([...existing, userId])] : existing.filter(id => id !== userId)
      checkCapacity(ids)
      const record = await rooms.findOneAndUpdate(
        { _id: room._id, type: 'public', $or: [{ ownerId: user.id }, { adminIds: user.id }] },
        { $set: { memberIds: ids } },
        { returnDocument: 'after' },
      )
      if (!record) throw manageDenied()
      return describePublicChange(record, user)
    },

    async createDirect(input, user) {
      requireAccount(user)
      const _id = parseObjectId(input?.userId, 'user')
      const otherId = _id.toHexString()
      if (user.id === otherId) throw invalidInput('Choose another account.')
      const other = await users.findOne({ _id, username: { $type: 'string' } }, { projection: { _id: 1 } })
      if (!other) throw invalidInput('Choose another registered account.')
      const participantIds = [user.id, otherId].sort()
      const filter = { type: 'direct', pairKey: participantIds.join(':') }
      let record
      let inserted = false
      try {
        const result = await rooms.findOneAndUpdate(filter, {
          $setOnInsert: {
            _id: new ObjectId().toHexString(), participantIds, ownerId: null,
            adminIds: [], memberIds: [], description: '', createdAt: new Date(),
          },
        }, { upsert: true, returnDocument: 'after', includeResultMetadata: true })
        record = result.value
        inserted = Boolean(result.lastErrorObject.upserted)
      } catch (error) {
        if (!isDuplicateKey(error)) throw error
        record = await rooms.findOne(filter)
        if (!record) throw error
      }
      return { room: await describeRoom(record, user), record, inserted }
    },

    async markRead(roomId, input, user) {
      const room = await requireRoom(roomId, user)
      const messageId = parseObjectId(input?.messageId, 'message')
      const message = await messages.findOne(
        { _id: messageId, roomId: room._id, ...visibleMessages }, { projection: { _id: 1 } },
      )
      if (!message) throw invalidInput('Select a message from this conversation.')
      const filter = { roomId: room._id, userId: user.id }
      const advances = { $gt: [messageId, { $ifNull: ['$lastReadMessageId', null] }] }
      const update = [{
        $set: {
          lastReadMessageId: { $cond: [advances, messageId, '$lastReadMessageId'] },
          readAt: { $cond: [advances, '$$NOW', '$readAt'] },
        },
      }]
      let marker
      try {
        marker = await roomReads.findOneAndUpdate(filter, update, { upsert: true, returnDocument: 'after' })
      } catch (error) {
        if (!isDuplicateKey(error)) throw error
        marker = await roomReads.findOneAndUpdate(filter, update, { returnDocument: 'after' })
      }
      return {
        room,
        receipt: { roomId: room._id, user, lastReadMessageId: marker.lastReadMessageId.toHexString(), readAt: marker.readAt.toISOString() },
      }
    },
  }
}

import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { ObjectId } from 'mongodb'
import { isDuplicateKey, sessionLifetimeMs } from '../db/mongo.js'
import { ChatError, forbidden, invalidInput, unauthorized } from './errors.js'
import { escapeRegex, textField } from './validation.js'

const deriveKey = promisify(scrypt)
const dummySalt = randomBytes(16).toString('hex')
const dummyKey = randomBytes(64)
const publicUserFields = { displayName: 1, username: 1, lastSeen: 1 }

export function userView({ _id, displayName, username = null }) {
  return { id: _id.toHexString(), displayName, username, isGuest: username === null }
}

export function requireAccount(user) {
  if (user.isGuest) throw forbidden('Sign in to a registered account to continue.')
}

function parseUsername(value) {
  const username = typeof value === 'string' ? value.trim() : ''
  if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) {
    throw invalidInput('Username must be 3–24 letters, digits or underscores.')
  }
  return username.toLowerCase()
}

function parsePassword(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 128) {
    throw invalidInput('Password must be 10–128 characters.')
  }
  return value
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex')
}

function invalidLogin() {
  return new ChatError('UNAUTHORIZED', 'Username or password is incorrect.', 401)
}

export function createAccounts({ users, sessions }) {
  async function issueSession(userId, kind, writeUser = () => {}) {
    const token = randomBytes(32).toString('base64url')
    const session = { _id: tokenHash(token), userId, kind, expiresAt: new Date(Date.now() + sessionLifetimeMs) }
    await sessions.insertOne(session)
    try {
      await writeUser()
    } catch (error) {
      await sessions.deleteOne({ _id: session._id })
      throw error
    }
    return token
  }

  async function authenticate(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw unauthorized()
    const session = await sessions.findOne({
      _id: tokenHash(token), expiresAt: { $gt: new Date() }, revokedAt: { $exists: false },
    })
    if (!session) throw unauthorized()
    const record = await users.findOne({ _id: session.userId }, { projection: publicUserFields })
    if (!record || (record.username ? 'account' : 'guest') !== session.kind) throw unauthorized()
    return { user: userView(record), sessionId: session._id, expiresAt: session.expiresAt }
  }

  async function revoke(sessionId) {
    await sessions.updateOne(
      { _id: sessionId, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date() } },
    )
    return sessionId
  }

  return {
    authenticate,
    revoke,

    async createSession(input) {
      const displayName = textField(input?.displayName, 'Display name', 2, 32)
      const record = { _id: new ObjectId(), displayName, lastSeen: new Date() }
      const token = await issueSession(record._id, 'guest', () => users.insertOne(record))
      return { token, user: userView(record) }
    },

    async register(input, guestToken) {
      const guest = guestToken === undefined ? null : await authenticate(guestToken)
      if (guest && !guest.user.isGuest) throw forbidden('Sign out before registering a different account.')
      const username = parseUsername(input?.username)
      const displayName = textField(input?.displayName, 'Display name', 2, 32)
      const password = parsePassword(input?.password)
      const salt = randomBytes(16).toString('hex')
      const key = await deriveKey(password, salt, 64)
      const _id = guest ? new ObjectId(guest.user.id) : new ObjectId()
      const account = { username, displayName, passwordSalt: salt, passwordKey: key.toString('hex') }

      let token
      try {
        token = await issueSession(_id, 'account', async () => {
          if (!guest) return users.insertOne({ _id, ...account, lastSeen: new Date() })
          await authenticate(guestToken)
          const change = await users.updateOne(
            { _id, username: { $exists: false } },
            { $set: account },
          )
          if (!change.modifiedCount) throw unauthorized()
        })
      } catch (error) {
        if (!isDuplicateKey(error)) throw error
        throw new ChatError('CONFLICT', 'That username is already taken.', 409)
      }

      // Matching the session kind to the user already invalidates the guest credential.
      return {
        credentials: { token, user: userView({ _id, ...account }) },
        retiredSessionId: guest?.sessionId,
      }
    },

    async login(input) {
      let username
      let password
      try {
        username = parseUsername(input?.username)
        password = parsePassword(input?.password)
      } catch {
        throw invalidLogin()
      }
      const record = await users.findOne({ username })
      const expected = record ? Buffer.from(record.passwordKey, 'hex') : dummyKey
      const key = await deriveKey(password, record?.passwordSalt ?? dummySalt, 64)
      if (!timingSafeEqual(key, expected) || !record) throw invalidLogin()
      return { token: await issueSession(record._id, 'account'), user: userView(record) }
    },

    async directory(value, user, onlineIds) {
      const query = value === undefined ? '' : textField(value, 'Search', 0, 100)
      const filter = { _id: { $ne: new ObjectId(user.id) }, username: { $type: 'string' } }
      if (query) {
        const match = new RegExp(escapeRegex(query), 'i')
        filter.$or = [{ username: match }, { displayName: match }]
      }
      const records = await users.aggregate([
        { $match: filter },
        { $project: { ...publicUserFields, online: { $in: ['$_id', onlineIds.map(id => new ObjectId(id))] } } },
        { $sort: { online: -1, displayName: 1, _id: 1 } },
        { $limit: 30 },
      ]).toArray()
      return records.map(record => ({
        ...userView(record), online: record.online, lastSeen: record.lastSeen.toISOString(),
      }))
    },

    async listMembers(isOnline) {
      const records = await users.find({}, { projection: publicUserFields })
        .sort({ displayName: 1, _id: 1 }).toArray()
      return records.map(record => {
        const user = userView(record)
        return { ...user, online: isOnline(user.id), lastSeen: record.lastSeen.toISOString() }
      })
    },

    markLastSeen(userId, lastSeen) {
      return users.updateOne({ _id: new ObjectId(userId) }, { $max: { lastSeen } })
    },
  }
}

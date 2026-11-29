import { ObjectId } from 'mongodb'
import { invalidInput } from './errors.js'

const objectIdPattern = /^[a-f0-9]{24}$/
const roomIdPattern = /^[A-Za-z0-9_-]{1,64}$/
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function textField(value, label, min, max) {
  const text = typeof value === 'string' ? value.trim() : undefined
  if (text === undefined || text.length < min || text.length > max) {
    throw invalidInput(`${label} must be ${min}–${max} characters.`)
  }
  return text
}

export function parseRoomId(value) {
  if (typeof value !== 'string' || !roomIdPattern.test(value)) {
    throw invalidInput('A valid room ID is required.')
  }
  return value
}

export function parseClientMessageId(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw invalidInput('Client message ID must be a UUID.')
  }
  return value.toLowerCase()
}

export function parseLimit(value, defaultLimit = 50, max = 100) {
  if (value === undefined) return defaultLimit
  if (typeof value !== 'string' || !/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > max) {
    throw invalidInput(`Limit must be an integer between 1 and ${max}.`)
  }
  return Number(value)
}

export function parseCursor(value) {
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(value)) {
    throw invalidInput('History cursor is invalid.')
  }
  let cursor
  try {
    cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
  } catch {
    throw invalidInput('History cursor is invalid.')
  }
  if (!Array.isArray(cursor) || cursor.length !== 2 ||
      !Number.isSafeInteger(cursor[0]) || Math.abs(cursor[0]) > 8.64e15 ||
      typeof cursor[1] !== 'string' || !objectIdPattern.test(cursor[1])) {
    throw invalidInput('History cursor is invalid.')
  }
  return { createdAt: new Date(cursor[0]), _id: new ObjectId(cursor[1]) }
}

export function encodeCursor(message) {
  return Buffer.from(JSON.stringify([message.createdAt.valueOf(), message._id.toHexString()]))
    .toString('base64url')
}

export function parseObjectId(value, label) {
  if (typeof value !== 'string' || !objectIdPattern.test(value)) {
    throw invalidInput(`A valid ${label} ID is required.`)
  }
  return new ObjectId(value)
}

export function booleanField(value, label) {
  if (typeof value !== 'boolean') throw invalidInput(`${label} must be a boolean.`)
  return value
}

export function escapeRegex(value) {
  return value.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&')
}

export function beforeFilter(value) {
  const before = parseCursor(value)
  if (!before) return {}
  return {
    $or: [
      { createdAt: { $lt: before.createdAt } },
      { createdAt: before.createdAt, _id: { $lt: before._id } },
    ],
  }
}

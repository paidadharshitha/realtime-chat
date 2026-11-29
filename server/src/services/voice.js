import { createHash } from 'node:crypto'
import { Binary, ObjectId } from 'mongodb'
import { isDuplicateKey, visibleMessages } from '../db/mongo.js'
import { ChatError, forbidden, invalidInput } from './errors.js'
import { parseClientMessageId, parseObjectId } from './validation.js'

export const maxVoiceBytes = 5 * 1024 * 1024
const uploadLifetimeMs = 24 * 60 * 60 * 1000

const signatures = new Map([
  ['audio/webm', bytes => bytes.length >= 5 && bytes.readUInt32BE(0) === 0x1a45dfa3],
  ['audio/ogg', bytes => bytes.length >= 27 && bytes.toString('ascii', 0, 4) === 'OggS' && bytes[4] === 0],
  ['audio/mp4', bytes => bytes.length >= 16 && bytes.toString('ascii', 4, 8) === 'ftyp' &&
    bytes.readUInt32BE(0) >= 16 && bytes.readUInt32BE(0) <= bytes.length],
  ['audio/wav', bytes => bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WAVE'],
])

function voiceNotFound() {
  return new ChatError('VOICE_NOT_FOUND', 'That recording is unavailable.', 404)
}

function uploadConflict() {
  return new ChatError('CONFLICT', 'That upload ID was already used for a different recording.', 409)
}

export function voiceView(voice) {
  const { id, mimeType, size, durationMs } = voice
  return { id, mimeType, size, durationMs, url: `/api/voice/${id}` }
}

function parseUpload(query, contentType) {
  const uploadId = parseClientMessageId(query.uploadId)
  const mimeType = contentType?.split(';', 1)[0].trim().toLowerCase()
  if (!signatures.has(mimeType)) throw invalidInput('Upload a WebM, Ogg, MP4 or WAV recording.')
  const duration = query.durationMs
  if (typeof duration !== 'string' || !/^\d{1,6}$/.test(duration) || Number(duration) < 1 || Number(duration) > 120_000) {
    throw invalidInput('Recording duration must be 1–120000 milliseconds.')
  }
  return { uploadId, durationMs: Number(duration), mimeType }
}

export function createVoice({ messages, voiceUploads }, rooms) {
  return {
    parseUpload,

    removeUpload(id, roomId, senderId) {
      return voiceUploads.deleteOne({ _id: new ObjectId(id), roomId, senderId })
    },

    async upload(room, user, metadata, bytes) {
      if (!Buffer.isBuffer(bytes) || bytes.length > maxVoiceBytes || !signatures.get(metadata.mimeType)(bytes)) {
        throw invalidInput('The audio data exceeds 5 MiB or does not match its recording format.')
      }
      const scoped = { roomId: room._id, senderId: user.id, uploadId: metadata.uploadId }
      const checksum = createHash('sha256').update(bytes).digest('hex')
      function result(record) {
        if (record.checksum !== checksum || record.mimeType !== metadata.mimeType || record.durationMs !== metadata.durationMs) {
          throw uploadConflict()
        }
        return voiceView(record)
      }
      const attached = await messages.findOne(
        { roomId: room._id, 'sender.id': user.id, 'voice.uploadId': metadata.uploadId, ...visibleMessages },
        { projection: { 'voice.bytes': 0 } },
      )
      if (attached) return result(attached.voice)
      const now = new Date()
      const found = await voiceUploads.findOne({ ...scoped, expiresAt: { $gt: now } }, { projection: { bytes: 0 } })
      if (found) return result(found)
      await voiceUploads.deleteOne({ ...scoped, expiresAt: { $lte: now } })
      const _id = new ObjectId()
      const record = {
        _id, id: _id.toHexString(), ...scoped, ...metadata, checksum,
        size: bytes.length, bytes: new Binary(bytes), expiresAt: new Date(now.getTime() + uploadLifetimeMs),
      }
      try {
        await voiceUploads.insertOne(record)
      } catch (error) {
        if (!isDuplicateKey(error)) throw error
        const previous = await voiceUploads.findOne(scoped, { projection: { bytes: 0 } })
        if (!previous) throw error
        return result(previous)
      }
      return voiceView(record)
    },

    async forMessage(voiceId, roomId, user) {
      const _id = parseObjectId(voiceId, 'voice')
      const attached = await messages.findOne({ 'voice.id': voiceId, ...visibleMessages }, { projection: { roomId: 1, 'sender.id': 1 } })
      if (attached) {
        if (attached.roomId !== roomId || attached.sender.id !== user.id) throw forbidden('Only your own recording can be attached here.')
        throw new ChatError('CONFLICT', 'That recording is already attached to a message.', 409)
      }
      const upload = await voiceUploads.findOne({ _id, expiresAt: { $gt: new Date() } })
      if (!upload) throw voiceNotFound()
      if (upload.roomId !== roomId || upload.senderId !== user.id) throw forbidden('Only your own recording can be attached here.')
      const { id, mimeType, size, durationMs, uploadId, checksum, bytes } = upload
      return { id, mimeType, size, durationMs, uploadId, checksum, bytes }
    },

    async download(id, user) {
      const _id = parseObjectId(id, 'voice')
      const attachedFilter = { 'voice.id': id, ...visibleMessages }
      const transientFilter = { _id, expiresAt: { $gt: new Date() } }
      const attached = await messages.findOne(attachedFilter, { projection: { roomId: 1 } })
      const location = attached ?? await voiceUploads.findOne(transientFilter, { projection: { roomId: 1, senderId: 1 } })
      if (!location) throw voiceNotFound()
      await rooms.requireRoom(location.roomId, user)
      const message = await messages.findOne({ ...attachedFilter, roomId: location.roomId }, { projection: { voice: 1 } })
      if (!message && location.senderId && location.senderId !== user.id) {
        throw forbidden('Only the uploader can play an unpublished recording.')
      }
      const voice = message?.voice ?? await voiceUploads.findOne({
        ...transientFilter, roomId: location.roomId, senderId: user.id,
      })
      if (!voice) throw voiceNotFound()
      return { mimeType: voice.mimeType, bytes: Buffer.from(voice.bytes.value()) }
    },
  }
}

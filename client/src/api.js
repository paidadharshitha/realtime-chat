export const apiOrigin = (import.meta.env?.VITE_API_URL ?? '').trim().replace(/\/$/, '')

export class RelayError extends Error {
  constructor(message, code, status) {
    super(message)
    this.code = code
    this.status = status
  }
}

export function isUnauthorized(error) {
  return error?.code === 'UNAUTHORIZED' || error?.status === 401
}

async function fetchApi(path, { token, signal, method, body, contentType, accept = 'application/json' }) {
  const headers = { Accept: accept }
  if (token) headers.Authorization = `Bearer ${token}`
  if (contentType) headers['Content-Type'] = contentType
  try {
    return await fetch(`${apiOrigin}/api${path.replace(/^\/api(?=\/|$)/, '')}`, {
      method, headers, body, signal,
    })
  } catch (error) {
    if (error.name === 'AbortError') throw error
    throw new RelayError('Relay could not be reached. Try again in a moment.', 'NETWORK_ERROR')
  }
}

function responseError(response, payload) {
  return new RelayError(
    payload?.error?.message || 'Relay could not complete the request. Try again.',
    payload?.error?.code,
    response.status,
  )
}

async function readJson(response) {
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload == null) throw responseError(response, payload)
  return payload
}

export async function request(path, { token, body, signal, method = body === undefined ? 'GET' : 'POST' } = {}) {
  return readJson(await fetchApi(path, {
    token,
    signal,
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    contentType: body === undefined ? undefined : 'application/json',
  }))
}

export async function requestAudio(path, { token, signal } = {}) {
  const response = await fetchApi(path, { token, signal, accept: 'audio/*', method: 'GET' })
  if (!response.ok) throw responseError(response, await response.json().catch(() => null))
  return response.blob()
}

export async function uploadVoice(roomId, { blob, durationMs, uploadId }, { token, signal } = {}) {
  const params = new URLSearchParams({ uploadId, durationMs })
  return readJson(await fetchApi(`/rooms/${encodeURIComponent(roomId)}/voice?${params}`, {
    token, signal, method: 'POST', body: blob, contentType: blob.type,
  }))
}

export const tokenKey = 'relay.guestToken'
const roomKey = 'relay.activeRoom'

function readLocal(key) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeLocal(key, value) {
  try {
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch {
    // A session still works when storage is blocked.
  }
}

export const readToken = () => readLocal(tokenKey)

export function saveToken(token) {
  if (readToken() !== token) writeLocal(roomKey, null)
  writeLocal(tokenKey, token)
}

export function saveSessionIfCurrent(token, priorToken, { upgrade = false, room } = {}) {
  const stored = readToken()
  if (stored !== priorToken && !(upgrade && stored === null)) return false
  saveToken(token)
  if (room) saveRoom(room, token)
  return true
}

export function clearSession(token) {
  if (token && readToken() === token) saveToken(null)
}

export const readRoom = (token) => readToken() === token ? readLocal(roomKey) : null

export function saveRoom(room, token) {
  if (readToken() === token) writeLocal(roomKey, room)
}

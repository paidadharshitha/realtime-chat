import assert from 'node:assert/strict'
import test from 'node:test'
import { clearSession, readRoom, readToken, saveRoom, saveToken } from '../src/api.js'

test('a departing tab preserves a newer guest session saved by another tab', (context) => {
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  })
  context.after(() => { delete globalThis.localStorage })

  saveToken('first-guest')
  saveRoom('general', 'first-guest')
  saveToken('new-guest')
  saveRoom('introductions', 'new-guest')

  saveRoom('random', 'first-guest')
  clearSession('first-guest')
  assert.equal(readToken(), 'new-guest')
  assert.equal(readRoom('new-guest'), 'introductions')

  clearSession('new-guest')
  assert.equal(readToken(), null)
  assert.equal(readRoom('new-guest'), null)
})

test('audio fetch accepts the canonical API path and authenticates the Blob request', async (context) => {
  const { requestAudio } = await import('../src/api.js')
  const originalFetch = globalThis.fetch
  context.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async (url, options) => {
    assert.equal(url, '/api/voice/clip')
    assert.equal(options.headers.Authorization, 'Bearer session')
    return new Response('clip', { headers: { 'Content-Type': 'audio/webm' } })
  }
  const audio = await requestAudio('/api/voice/clip', { token: 'session' })
  assert.equal(audio.type, 'audio/webm')
  assert.equal(await audio.text(), 'clip')
})

test('voice upload sends raw bytes and room metadata while JSON updates keep their explicit method', async (context) => {
  const { request, uploadVoice } = await import('../src/api.js')
  const originalFetch = globalThis.fetch
  context.after(() => { globalThis.fetch = originalFetch })
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push({ url, ...options })
    return Response.json({ voice: { id: 'clip' } })
  }
  const blob = new Blob(['clip'], { type: 'audio/webm' })
  await uploadVoice('general', { blob, durationMs: 1000, uploadId: 'attempt' }, { token: 'session' })
  await request('/rooms/general', { token: 'session', method: 'PATCH', body: { name: 'Lounge' } })
  assert.deepEqual(requests.map(({ url, method, body }) => ({ url, method, body })), [
    { url: '/api/rooms/general/voice?uploadId=attempt&durationMs=1000', method: 'POST', body: blob },
    { url: '/api/rooms/general', method: 'PATCH', body: '{"name":"Lounge"}' },
  ])
  assert.equal(requests[0].headers['Content-Type'], 'audio/webm')
  assert.equal(requests[0].headers.Authorization, 'Bearer session')
})

test('guest upgrade can adopt its replacement after revocation but preserves an intervening sign-in', async (context) => {
  const { saveSessionIfCurrent } = await import('../src/api.js')
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  })
  context.after(() => { delete globalThis.localStorage })

  saveToken('original-guest')
  saveRoom('general', 'original-guest')
  clearSession('original-guest')
  assert.equal(saveSessionIfCurrent('upgraded-token', 'original-guest', { upgrade: true, room: 'general' }), true)
  assert.equal(readToken(), 'upgraded-token')
  assert.equal(readRoom('upgraded-token'), 'general')
  assert.equal(saveSessionIfCurrent('late-upgrade', 'original-guest', { upgrade: true }), false)
  clearSession('original-guest')
  assert.equal(readToken(), 'upgraded-token')
})

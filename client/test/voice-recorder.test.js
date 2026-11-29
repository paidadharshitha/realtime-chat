import assert from 'node:assert/strict'
import test from 'node:test'

import * as voice from '../src/voice-recorder.js'

function deferred() {
  let resolve
  const promise = new Promise((finish) => { resolve = finish })
  return { promise, resolve }
}

function setup({ permission, supportedType = 'audio/ogg;codecs=opus', failStart = false } = {}) {
  let recorder
  let trackStops = 0
  let prompts = 0
  let clock = 1_000
  const timers = new Map()
  const changes = []
  const stream = { getTracks: () => [{ stop: () => { trackStops++ } }] }
  class Recorder {
    static isTypeSupported(mimeType) { return mimeType === supportedType }
    constructor(input, options) {
      assert.equal(input, stream)
      this.mimeType = options.mimeType || 'audio/webm'
      this.state = 'inactive'
      recorder = this
    }
    start() {
      if (failStart) throw new Error('start failed')
      this.state = 'recording'
    }
    stop() { this.state = 'inactive' }
  }
  const controller = voice.createVoiceRecorder({
    onState: (value) => changes.push(value),
    mediaDevices: { getUserMedia: (constraints) => {
      assert.deepEqual(constraints, { audio: true })
      prompts++
      return permission?.promise || Promise.resolve(stream)
    } },
    Recorder,
    now: () => clock,
    schedule: (callback, delay) => {
      const timer = Symbol()
      timers.set(timer, { callback, due: clock + delay })
      return timer
    },
    cancelTimer: (timer) => timers.delete(timer),
  })
  assert.ok(controller, 'recorder controller is available')
  return {
    controller, changes, stream,
    get prompts() { return prompts },
    get trackStops() { return trackStops },
    get recorder() { return recorder },
    advance(ms) {
      clock += ms
      for (const [id, timer] of timers) {
        if (timer.due <= clock) {
          timers.delete(id)
          timer.callback()
        }
      }
    },
    pushAudio(size = 8) {
      recorder.ondataavailable?.({ data: new Blob([new Uint8Array(size)], { type: recorder.mimeType }) })
    },
    finish() { recorder.onstop?.() },
  }
}

test('only Record requests permission and cancellation releases a late stream', async () => {
  const permission = deferred()
  const media = setup({ permission })
  assert.equal(media.prompts, 0)
  const starting = media.controller.start()
  assert.equal(media.prompts, 1)
  media.controller.cancel()
  permission.resolve(media.stream)
  await starting
  assert.equal(media.trackStops, 1)
  assert.equal(media.recorder, undefined)
  assert.equal(media.changes.at(-1).phase, 'idle')
})

test('the recording cap stops the microphone and produces a preview with the supported MIME type', async () => {
  const media = setup()
  await media.controller.start()
  assert.equal(media.recorder.mimeType, 'audio/ogg;codecs=opus')
  assert.equal(media.changes.at(-1).phase, 'recording')
  media.advance(119_999)
  assert.equal(media.trackStops, 0)
  media.advance(1)
  assert.equal(media.trackStops, 1)
  media.pushAudio()
  media.finish()
  const preview = media.changes.at(-1)
  assert.equal(preview.phase, 'preview')
  assert.equal(preview.durationMs, 120_000)
  assert.equal(preview.blob.size, 8)
  assert.match(preview.blob.type, /^audio\/ogg/)
})

test('cancelling an active recording discards data and releases tracks once', async () => {
  const media = setup()
  await media.controller.start()
  media.pushAudio()
  media.controller.cancel()
  media.finish()
  media.advance(120_000)
  assert.equal(media.trackStops, 1)
  assert.equal(media.changes.at(-1).phase, 'idle')
})

test('a recorder start failure releases the acquired microphone', async () => {
  const media = setup({ failStart: true })
  await media.controller.start()
  assert.equal(media.trackStops, 1)
  assert.equal(media.changes.at(-1).phase, 'error')
})

test('oversize audio cannot reach preview and releases the microphone', async () => {
  const media = setup()
  await media.controller.start()
  media.pushAudio(5 * 1024 * 1024)
  media.pushAudio(1)
  media.finish()
  assert.equal(media.trackStops, 1)
  assert.equal(media.changes.at(-1).phase, 'error')
  assert.match(media.changes.at(-1).error, /5 MB/)
})

test('cancelling a pending audio fetch aborts it and prevents any late object URL', async () => {
  const response = deferred()
  const source = voice.createAudioSource({
    createURL: () => assert.fail('stale response created an object URL'),
    revokeURL: () => assert.fail('no URL should be created'),
  })
  assert.ok(source, 'audio source controller is available')
  let signal
  const loading = source.load((requestSignal) => {
    signal = requestSignal
    return response.promise
  })
  source.clear()
  assert.equal(signal.aborted, true)
  response.resolve(new Blob(['audio']))
  assert.equal(await loading, null)
})

test('replacing and clearing an audio preview revoke each object URL once', async () => {
  const revoked = []
  let generated = 0
  const source = voice.createAudioSource({
    createURL: () => `blob:test-${++generated}`,
    revokeURL: (url) => revoked.push(url),
  })
  assert.ok(source, 'audio source controller is available')
  assert.equal(await source.load(() => new Blob(['one'])), 'blob:test-1')
  assert.equal(await source.load(() => new Blob(['two'])), 'blob:test-2')
  assert.deepEqual(revoked, ['blob:test-1'])
  source.clear()
  source.clear()
  assert.deepEqual(revoked, ['blob:test-1', 'blob:test-2'])
})

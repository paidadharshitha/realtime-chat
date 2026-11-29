export const maxVoiceDuration = 120_000

const maxVoiceBytes = 5 * 1024 * 1024
const mimeTypes = [
  'audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/wav',
]
const supportedMime = (mime) => mimeTypes.includes(mime?.split(';', 1)[0].toLowerCase())
const sizeError = 'The voice note exceeds 5 MB. Record a shorter note.'

function stopTracks(stream) {
  for (const track of stream?.getTracks() || []) track.stop()
}

function permissionError(error) {
  switch (error.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access was blocked. Allow microphone access in your browser to record.'
    case 'NotFoundError':
    case 'NotReadableError':
      return 'Relay could not use a microphone. Check that one is connected and available.'
    default:
      return 'Relay could not record audio. Try recording again.'
  }
}

export function createVoiceRecorder({
  onState,
  mediaDevices = globalThis.navigator?.mediaDevices,
  Recorder = globalThis.MediaRecorder,
  now = () => performance.now(),
  schedule = setTimeout,
  cancelTimer = clearTimeout,
}) {
  let current = null

  function release(session) {
    current = null
    cancelTimer(session.timer)
    const recorder = session.recorder
    if (recorder) {
      recorder.ondataavailable = null
      recorder.onstop = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') {
        try { recorder.stop() } catch { /* The microphone may have disconnected. */ }
      }
    }
    stopTracks(session.stream)
    session.chunks = []
  }

  function fail(session, error) {
    release(session)
    onState({ phase: 'error', error })
  }

  function stop() {
    const session = current
    if (!session?.recorder || session.recorder.state === 'inactive') return
    cancelTimer(session.timer)
    session.duration = now() - session.started
    onState({ phase: 'finishing' })
    try {
      session.recorder.stop()
      stopTracks(session.stream)
      session.stream = null
    } catch {
      fail(session, 'Relay could not finish the recording. Try again.')
    }
  }

  async function start() {
    if (current) return
    if (!mediaDevices?.getUserMedia || !Recorder) {
      onState({ phase: 'error', error: 'Voice recording is unavailable in this browser. Open Relay on HTTPS or localhost in a browser with microphone support.' })
      return
    }

    const session = { chunks: [], size: 0 }
    current = session
    onState({ phase: 'requesting' })
    try {
      const stream = await mediaDevices.getUserMedia({ audio: true })
      if (current !== session) {
        stopTracks(stream)
        return
      }
      session.stream = stream

      const mimeType = mimeTypes.find((type) => Recorder.isTypeSupported?.(type))
      const recorder = new Recorder(stream, { audioBitsPerSecond: 64_000, ...(mimeType ? { mimeType } : {}) })
      session.recorder = recorder
      recorder.ondataavailable = ({ data }) => {
        if (current !== session || !data?.size) return
        session.size += data.size
        if (session.size > maxVoiceBytes) {
          fail(session, sizeError)
          return
        }
        session.chunks.push(data)
      }
      recorder.onerror = () => fail(session, 'Recording stopped unexpectedly. Check your microphone and try again.')
      recorder.onstop = () => {
        const type = session.chunks[0]?.type || recorder.mimeType || mimeType
        const durationMs = Math.min(maxVoiceDuration, Math.max(1, Math.round(session.duration ?? now() - session.started)))
        if (!session.size || !supportedMime(type)) {
          fail(session, 'No playable audio was recorded. Try recording again with a supported browser and microphone.')
          return
        }
        const blob = new Blob(session.chunks, { type })
        release(session)
        onState({ phase: 'preview', durationMs, blob })
      }
      session.started = now()
      recorder.start(1000)
      session.timer = schedule(stop, maxVoiceDuration)
      onState({ phase: 'recording', startedAt: session.started })
    } catch (error) {
      if (current === session) fail(session, permissionError(error))
    }
  }

  return {
    start,
    stop,
    cancel({ notify = true } = {}) {
      if (current) release(current)
      if (notify) onState({ phase: 'idle' })
    },
  }
}

export function createAudioSource({
  createURL = (blob) => URL.createObjectURL(blob),
  revokeURL = (url) => URL.revokeObjectURL(url),
} = {}) {
  let pending = null
  let url = null

  function clear() {
    pending?.abort()
    pending = null
    if (url) revokeURL(url)
    url = null
  }

  return {
    clear,
    async load(getBlob) {
      clear()
      const controller = new AbortController()
      pending = controller
      try {
        const blob = await getBlob(controller.signal)
        if (controller.signal.aborted) return null
        url = createURL(blob)
        return url
      } catch (error) {
        if (controller.signal.aborted) return null
        throw error
      } finally {
        if (pending === controller) pending = null
      }
    },
  }
}

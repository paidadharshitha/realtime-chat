import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Mic, Play, Send, Square, X } from 'lucide-react'
import { requestAudio, uploadVoice } from './api.js'
import { createAudioSource, createVoiceRecorder, maxVoiceDuration } from './voice-recorder.js'

function formatDuration(milliseconds) {
  const seconds = Math.round(milliseconds / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function VoiceMessage({ voice, token }) {
  return <VoicePlayer key={voice.id} voice={voice} token={token} />
}

function VoicePlayer({ voice, token }) {
  const [source] = useState(createAudioSource)
  const [url, setUrl] = useState(null)
  const [status, setStatus] = useState('idle')
  const [error, setError] = useState('')
  const audio = useRef(null)

  useLayoutEffect(() => () => source.clear(), [source])
  useEffect(() => {
    // Some browsers require another gesture after a network request. Keep
    // native controls available when automatic playback is blocked.
    if (url) audio.current?.play().catch(() => {})
  }, [url])

  async function play() {
    setStatus('loading')
    setError('')
    try {
      const next = await source.load((signal) => requestAudio(
        `/api/voice/${encodeURIComponent(voice.id)}`, { token, signal },
      ))
      if (next) {
        setUrl(next)
        setStatus('idle')
      }
    } catch (failure) {
      setError(failure.message || 'Relay could not load the voice note.')
      setStatus('idle')
    }
  }

  function playbackFailed() {
    source.clear()
    setUrl(null)
    setError('This voice note could not be played in your browser.')
  }

  return (
    <div className="voice-message">
      {url ? (
        <audio ref={audio} controls preload="metadata" src={url} onError={playbackFailed} aria-label="Voice note" />
      ) : (
        <button type="button" className="message-tool-button voice-play" disabled={status === 'loading'} onClick={play}>
          <Play size={16} aria-hidden="true" />
          {status === 'loading' ? 'Loading voice note…' : error ? 'Retry voice note' : 'Play voice note'}
          <span className="voice-duration">{formatDuration(voice.durationMs)}</span>
        </button>
      )}
      {error && <p className="message-feature-error" role="alert">{error}</p>}
    </div>
  )
}

function PreviewAudio({ blob }) {
  const [source] = useState(createAudioSource)
  const [url, setUrl] = useState(null)

  useLayoutEffect(() => {
    source.load(() => blob).then((next) => {
      if (next) setUrl(next)
    }).catch(() => setUrl(''))
    return () => source.clear()
  }, [blob, source])

  function playbackFailed() {
    source.clear()
    setUrl('')
  }

  if (url === '') return <p className="message-feature-error" role="alert">This browser could not preview the recording.</p>
  return url && <audio controls preload="metadata" src={url} onError={playbackFailed} aria-label="Voice note preview" />
}

function RecordingTime({ startedAt }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    function update() {
      setElapsed(Math.min(maxVoiceDuration, Math.max(0, performance.now() - startedAt)))
    }
    update()
    const interval = setInterval(update, 250)
    return () => clearInterval(interval)
  }, [startedAt])

  return <span className="voice-duration">{formatDuration(elapsed)} / 2:00</span>
}

export function VoiceComposer({ room, token, canSend, sendVoice, close }) {
  const [recording, setRecording] = useState({ phase: 'idle' })
  const [recorder] = useState(() => createVoiceRecorder({ onState: setRecording }))
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const uploadRequest = useRef(null)
  const uploadId = useRef(null)
  const latestSend = useRef(sendVoice)
  const recordButton = useRef(null)
  const stopButton = useRef(null)
  const preview = useRef(null)

  useLayoutEffect(() => {
    latestSend.current = sendVoice
  }, [sendVoice])

  useLayoutEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') recorder.stop()
    }
    function cancelCapture() {
      uploadRequest.current?.abort()
      uploadRequest.current = null
      recorder.cancel()
      setSending(false)
      setError('')
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', cancelCapture)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', cancelCapture)
      uploadRequest.current?.abort()
      recorder.cancel({ notify: false })
    }
  }, [recorder])

  useLayoutEffect(() => {
    if (recording.phase === 'idle') recordButton.current?.focus()
    if (recording.phase === 'recording') {
      if (document.visibilityState === 'hidden') recorder.stop()
      else stopButton.current?.focus()
    }
    if (recording.phase === 'preview') preview.current?.focus()
  }, [recorder, recording.phase])

  async function send() {
    if (!canSend || uploadRequest.current || recording.phase !== 'preview') return
    const controller = new AbortController()
    uploadRequest.current = controller
    const { blob, durationMs } = recording
    setSending(true)
    setError('')
    try {
      uploadId.current ||= crypto.randomUUID()
      const { voice } = await uploadVoice(room.id, { blob, durationMs, uploadId: uploadId.current }, {
        token, signal: controller.signal,
      })
      if (!controller.signal.aborted && !latestSend.current(voice)) {
        setError('Relay could not send the voice note. Rejoin the room and try again.')
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure.message || 'Relay could not upload the voice note.')
    } finally {
      if (uploadRequest.current === controller) {
        uploadRequest.current = null
        if (!controller.signal.aborted) setSending(false)
      }
    }
  }

  function record() {
    uploadId.current = null
    setError('')
    void recorder.start()
  }

  const { phase } = recording
  return (
    <div className="voice-composer" role="group" aria-label="Record a voice note">
      <div className="voice-composer-controls">
        {(phase === 'idle' || phase === 'error') && (
          <button type="button" className="secondary-button" ref={recordButton} onClick={record}>
            <Mic size={16} aria-hidden="true" /> {phase === 'error' ? 'Try recording again' : 'Record'}
          </button>
        )}
        {phase === 'requesting' && <span role="status">Waiting for microphone access…</span>}
        {phase === 'finishing' && <span role="status">Preparing preview…</span>}
        {phase === 'recording' && (
          <>
            <span className="voice-recording-label"><i aria-hidden="true" /> Recording</span>
            <RecordingTime startedAt={recording.startedAt} />
            <button type="button" className="secondary-button" ref={stopButton} onClick={recorder.stop}>
              <Square size={15} aria-hidden="true" /> Stop recording
            </button>
          </>
        )}
        {phase === 'preview' && (
          <>
            <div className="voice-preview" ref={preview} tabIndex={-1} aria-label="Preview your voice note">
              <PreviewAudio blob={recording.blob} />
            </div>
            <button type="button" className="primary-button" disabled={!canSend || sending} onClick={send}>
              <Send size={16} aria-hidden="true" /> {sending ? 'Sending voice note…' : 'Send voice note'}
            </button>
          </>
        )}
        <button type="button" className="message-tool-button voice-cancel" onClick={close}>
          <X size={16} aria-hidden="true" /> Cancel
        </button>
      </div>
      {(error || recording.error) && <p className="message-feature-error" role="alert">{error || recording.error}</p>}
    </div>
  )
}

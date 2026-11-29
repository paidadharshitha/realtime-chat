import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, BarChart3, MessageCircle, Mic, Send } from 'lucide-react'
import { compareMessages } from './chat-state.js'
import { Avatar, InlineError } from './ui.jsx'
import { ConversationTools, DeleteMessageDialog, PollComposer, ReplyQuote, RichMessage } from './message-features.jsx'
import { lastVisibleMessageId, replySnapshot, visibleMessages, visibleReply } from './message-features.js'
import { VoiceComposer } from './voice-message.jsx'
import './message-features.css'

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })

function sameDate(left, right) {
  return left.toDateString() === right.toDateString()
}

function dayTitle(date) {
  const today = new Date()
  if (sameDate(date, today)) return 'Today'
  today.setDate(today.getDate() - 1)
  return sameDate(date, today) ? 'Yesterday' : dateFormat.format(date)
}

function Feed({ room, chat, scroller, token, user, onReply, onDelete, readEnabled }) {
  const { conversation, connection, controls, deletedMessages } = chat
  const { messages, outbox, joined, historyReady, loadingOlder, loadingLatest, nextCursor, joinError, historyError } = conversation
  const items = useMemo(() => visibleMessages([
    ...messages,
    ...(joined ? outbox.filter((message) => room.id === message.roomId) : []),
  ], deletedMessages).sort(compareMessages), [messages, outbox, joined, room.id, deletedMessages])
  const feedContent = useRef(null)
  const starred = useMemo(() => new Set(chat.starredIds || []), [chat.starredIds])
  const nearBottom = useRef(true)
  const anchor = useRef(null)
  const lastId = useRef(null)
  const positioned = useRef(false)
  const [showLatest, setShowLatest] = useState(false)

  const reportReadPosition = useCallback(() => {
    const element = scroller.current
    const foreground = readEnabled && document.visibilityState === 'visible' && document.hasFocus()
    let id = null
    if (element && historyReady && conversation.joined && foreground) {
      const bounds = element.getBoundingClientRect()
      const viewport = window.visualViewport
      const viewportTop = viewport?.offsetTop ?? 0
      const clip = {
        top: Math.max(bounds.top + element.clientTop, viewportTop),
        bottom: bounds.top + element.clientTop + element.clientHeight,
      }
      const rows = Array.from(element.querySelectorAll('[data-read-message]'), (row) => {
        const { top, bottom } = row.getBoundingClientRect()
        return { id: row.dataset.readMessage, top, bottom }
      })
      id = lastVisibleMessageId(rows, clip, viewport ? viewportTop + viewport.height : window.innerHeight, foreground)
    }
    controls.current?.setReadPosition?.(room.id, id)
  }, [controls, conversation.joined, historyReady, readEnabled, room.id, scroller])

  function saveScrollAnchor() {
    const element = scroller.current
    if (!element) return
    const top = element.getBoundingClientRect().top
    const first = Array.from(element.querySelectorAll('[data-message-key]'))
      .find((item) => item.getBoundingClientRect().bottom >= top)
    if (first) anchor.current = { key: first.dataset.messageKey, top: first.getBoundingClientRect().top }
  }

  useLayoutEffect(() => {
    const element = scroller.current
    if (!element) return
    const latest = items.at(-1)?.id
    if (!historyReady) positioned.current = false
    if (anchor.current) {
      const { key, top } = anchor.current
      const item = Array.from(element.querySelectorAll('[data-message-key]'))
        .find((candidate) => candidate.dataset.messageKey === key)
      if (item) element.scrollTop += item.getBoundingClientRect().top - top
      anchor.current = null
    } else if (nearBottom.current || (!positioned.current && historyReady)) {
      element.scrollTop = element.scrollHeight
    } else if (latest && latest !== lastId.current && !deletedMessages?.has(lastId.current)) {
      setShowLatest(true)
    }
    lastId.current = latest
    positioned.current ||= historyReady
    reportReadPosition()
  }, [deletedMessages, items, historyReady, loadingOlder, loadingLatest, reportReadPosition, scroller])

  useLayoutEffect(() => {
    if (!readEnabled) return
    const viewport = window.visualViewport
    const clearReadPosition = () => controls.current?.setReadPosition?.(room.id, null)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(reportReadPosition) : null
    if (scroller.current) observer?.observe(scroller.current)
    if (feedContent.current) observer?.observe(feedContent.current)
    window.addEventListener('focus', reportReadPosition)
    window.addEventListener('blur', clearReadPosition)
    window.addEventListener('resize', reportReadPosition)
    viewport?.addEventListener('resize', reportReadPosition)
    viewport?.addEventListener('scroll', reportReadPosition)
    document.addEventListener('visibilitychange', reportReadPosition)
    reportReadPosition()
    return () => {
      observer?.disconnect()
      window.removeEventListener('focus', reportReadPosition)
      window.removeEventListener('blur', clearReadPosition)
      window.removeEventListener('resize', reportReadPosition)
      viewport?.removeEventListener('resize', reportReadPosition)
      viewport?.removeEventListener('scroll', reportReadPosition)
      document.removeEventListener('visibilitychange', reportReadPosition)
      clearReadPosition()
    }
  }, [controls, readEnabled, reportReadPosition, room.id, scroller])

  function onScroll() {
    const { scrollHeight, clientHeight, scrollTop } = scroller.current
    nearBottom.current = scrollHeight - clientHeight - scrollTop < 96
    if (nearBottom.current) setShowLatest(false)
    reportReadPosition()
  }

  function jumpToLatest() {
    const element = scroller.current
    if (element) {
      element.focus({ preventScroll: true })
      element.scrollTop = element.scrollHeight
    }
    nearBottom.current = true
    setShowLatest(false)
    reportReadPosition()
  }

  const waitingForHistory = !items.length && !historyReady && !joinError && !historyError
  const isEmpty = historyReady && !items.length && !historyError

  return (
    <div className="feed-area">
      <div className="feed-scroll" ref={scroller} onScroll={onScroll} tabIndex={0} role="region" aria-label={`Messages in ${room.name}`}>
        <div className="feed-content" ref={feedContent}>
          {joinError && <InlineError message={joinError} actionLabel="Join again" action={() => controls.current?.retryJoin()} />}
          {historyError && (
            <InlineError
              message={historyError.text}
              action={() => historyError.older
                ? controls.current?.loadOlder(saveScrollAnchor)
                : controls.current?.loadLatest()}
            />
          )}
          {nextCursor && (
            <div className="load-older">
              <button
                className="secondary-button"
                type="button"
                disabled={loadingOlder || loadingLatest || !conversation.joined}
                onClick={() => controls.current?.loadOlder(saveScrollAnchor)}
              >
                <ArrowUp size={15} aria-hidden="true" />
                {loadingOlder ? 'Loading messages…' : 'Load earlier messages'}
              </button>
            </div>
          )}
          {waitingForHistory && (
            connection !== 'connected'
              ? <p className="feed-note" role="status">Waiting for a connection…</p>
              : <div className="message-skeleton" role="status" aria-label="Loading messages">
                <i /><div><i /><i /></div>
              </div>
          )}
          {isEmpty && (
            <div className="empty-room">
              <span className="empty-icon"><MessageCircle size={28} strokeWidth={1.6} aria-hidden="true" /></span>
              <h2>Start the conversation</h2>
              <p>Send the first message in {room.name}.</p>
            </div>
          )}
          {items.length > 0 && (
            <ol className="message-list" aria-label="Conversation">
              {items.map((message, index) => {
                const previous = items[index - 1]
                const date = new Date(message.createdAt)
                const previousDate = previous && new Date(previous.createdAt)
                const newDay = !previous || !sameDate(date, previousDate)
                const grouped = !newDay && previous.sender.id === message.sender.id
                  && date - previousDate < 5 * 60_000 && !message.status && !previous.status
                const time = timeFormat.format(date)
                return (
                  <li key={message.id} data-message-key={message.id}>
                    {newDay && <div className="day-divider"><span>{dayTitle(date)}</span></div>}
                    <article className={`message-row${grouped ? ' message-row--grouped' : ''}`} tabIndex={-1} aria-label={`${message.sender.displayName} at ${time}`}>
                      {!grouped && <Avatar user={message.sender} />}
                      <div className="message-body">
                        <RichMessage
                          message={message}
                          token={token}
                          user={user}
                          controls={controls}
                          starred={starred.has(message.id)}
                          onReply={onReply}
                          onDelete={onDelete}
                          readMarker
                        >
                          {!grouped && (
                            <div className="message-meta">
                              <strong>{message.sender.displayName}</strong>
                              <time dateTime={message.createdAt}>{time}</time>
                            </div>
                          )}
                        </RichMessage>
                        {message.status === 'sending' && <p className="message-delivery" role="status">Sending…</p>}
                        {message.status === 'failed' && (
                          <div className="message-delivery message-delivery--failed" role="status">
                            <span>{message.error}</span>
                            <button
                              type="button"
                              className="text-action"
                              disabled={!conversation.joined || connection !== 'connected'}
                              onClick={() => controls.current?.retrySend(message)}
                            >
                              Retry send
                            </button>
                          </div>
                        )}
                      </div>
                    </article>
                  </li>
                )
              })}
            </ol>
          )}
        </div>
      </div>
      {showLatest && items.length > 0 && (
        <button className="secondary-button latest-button" type="button" onClick={jumpToLatest}>
          <ArrowDown size={16} aria-hidden="true" /> New messages
        </button>
      )}
    </div>
  )
}

function typingLabel(people) {
  if (people.length === 1) return `${people[0].displayName} is typing…`
  if (people.length === 2) return `${people[0].displayName} and ${people[1].displayName} are typing…`
  if (people.length) return `${people.length} people are typing…`
  return ''
}

export function Conversation(props) {
  return <RoomConversation key={`${props.token}:${props.room.id}`} {...props} />
}

function RoomConversation({ room, chat, draft, changeDraft, token, user = chat.user, readEnabled = true }) {
  const { conversation, connection, typing, controls, deletedMessages } = chat
  const [replyDraft, setReply] = useState(null)
  const [mode, setMode] = useState('text')
  const [deleteTarget, setDeleteTarget] = useState(null)
  const nextFocus = useRef(null)
  const deleteFocus = useRef(null)
  const input = useRef(null)
  const pollButton = useRef(null)
  const voiceButton = useRef(null)
  const scroller = useRef(null)
  const canSend = conversation.joined && connection === 'connected'
  const label = typingLabel(typing)
  const reply = connection === 'connected' ? visibleReply(replyDraft, deletedMessages) : null
  const showDeleteDialog = deleteTarget && !deletedMessages?.has(deleteTarget.id)

  useLayoutEffect(() => {
    if (mode === 'text' && nextFocus.current) {
      nextFocus.current.current?.focus()
      nextFocus.current = null
    }
  }, [mode])

  useLayoutEffect(() => {
    if (replyDraft && !reply) setReply(null)
  }, [reply, replyDraft])

  useLayoutEffect(() => {
    if (deleteTarget && !showDeleteDialog) {
      setDeleteTarget(null)
      scroller.current?.focus({ preventScroll: true })
    } else if (!deleteTarget && deleteFocus.current) {
      const target = deleteFocus.current.isConnected ? deleteFocus.current : scroller.current
      deleteFocus.current = null
      target?.focus({ preventScroll: true })
    }
  }, [deleteTarget, showDeleteDialog])

  function requestDelete(id, trigger) {
    if (!deletedMessages?.has(id)) setDeleteTarget({ id, trigger })
  }

  function closeDeleteDialog(restoreFocus) {
    deleteFocus.current = restoreFocus
    setDeleteTarget(null)
  }

  function onReply(message) {
    if (connection !== 'connected' || deletedMessages?.has(message.id)) return
    setReply(replySnapshot(message))
    if (mode === 'text') input.current?.focus()
  }

  function send(message) {
    if (!canSend) return false
    const replyFields = reply ? { replyToId: reply.id, replyTo: reply } : {}
    if (!controls.current?.send(room.id, { ...message, ...replyFields })) return false
    setReply(null)
    return true
  }

  function submit() {
    const text = draft.trim()
    if (text && text.length <= 2000 && send({ type: 'text', text })) {
      changeDraft('')
      input.current?.focus()
    }
  }

  function sendPoll(poll) {
    if (send({ type: 'poll', poll, text: poll.question })) {
      nextFocus.current = input
      setMode('text')
    }
  }

  function sendVoice(voice) {
    if (!send({ type: 'voice', voice, voiceId: voice.id })) return false
    nextFocus.current = input
    setMode('text')
    return true
  }

  function closeComposer() {
    nextFocus.current = mode === 'poll' ? pollButton : voiceButton
    setMode('text')
  }

  function jumpToMessage(id) {
    const message = Array.from(scroller.current?.querySelectorAll('[data-message-key]') || [])
      .find((item) => item.dataset.messageKey === id)?.querySelector('article')
    message?.scrollIntoView({ block: 'center' })
    message?.focus({ preventScroll: true })
  }

  function onComposerKeyDown(event) {
    if (event.key !== 'Escape') return
    if (mode !== 'text') closeComposer()
    else if (reply) {
      setReply(null)
      input.current?.focus()
    }
  }

  return (
    <>
      <ConversationTools room={room} token={token} chat={chat} user={user} onReply={onReply} onDelete={requestDelete} jumpToMessage={jumpToMessage} />
      <Feed room={room} chat={chat} scroller={scroller} token={token} user={user} onReply={onReply} onDelete={requestDelete} readEnabled={readEnabled && !showDeleteDialog} />
      {showDeleteDialog && (
        <DeleteMessageDialog
          remove={() => controls.current.deleteMessage(deleteTarget.id)}
          cancel={() => closeDeleteDialog(deleteTarget.trigger)}
          done={() => closeDeleteDialog(scroller.current)}
        />
      )}
      <div className="composer-area" onKeyDown={onComposerKeyDown}>
        <div className="typing-status" aria-live="polite">{label}</div>
        <div className="composer-form">
          {reply && <ReplyQuote message={reply} clear={() => { setReply(null); input.current?.focus() }} />}
          {mode === 'poll' && <PollComposer canSend={canSend} close={closeComposer} sendPoll={sendPoll} />}
          {mode === 'voice' && (
            <VoiceComposer room={room} token={token} canSend={canSend} sendVoice={sendVoice} close={closeComposer} />
          )}
          {mode === 'text' && (
            <form onSubmit={(event) => { event.preventDefault(); submit() }}>
              <label className="sr-only" htmlFor="message">Message {room.name}</label>
              <span id="composer-keyboard" className="sr-only">Enter sends your message. Shift plus Enter starts a new line.</span>
              <div className="composer">
                <textarea
                  ref={input}
                  id="message"
                  rows={1}
                  maxLength={2000}
                  spellCheck
                  value={draft}
                  placeholder={`Message ${room.type === 'direct' ? room.name : `#${room.name}`}`}
                  aria-describedby="composer-keyboard"
                  onBlur={() => controls.current?.stopTyping()}
                  onChange={(event) => {
                    const value = event.target.value
                    changeDraft(value)
                    if (value.trim()) controls.current?.reportTyping()
                    else controls.current?.stopTyping()
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key !== 'Enter' || event.shiftKey
                      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
                    ) return
                    event.preventDefault()
                    submit()
                  }}
                />
                <button
                  className="primary-button send-button"
                  type="submit"
                  aria-label="Send message"
                  title="Send message"
                  disabled={!canSend || !draft.trim()}
                >
                  <Send size={18} aria-hidden="true" />
                </button>
              </div>
              <div className="composer-footer">
                <div className="composer-tools" role="group" aria-label="Message formats">
                  <button className="message-tool-button" type="button" ref={pollButton} onClick={() => setMode('poll')}>
                    <BarChart3 size={16} aria-hidden="true" /> Poll
                  </button>
                  <button className="message-tool-button" type="button" ref={voiceButton} onClick={() => setMode('voice')}>
                    <Mic size={16} aria-hidden="true" /> Voice note
                  </button>
                </div>
                {(!canSend || draft.length >= 1800) && (
                  <div className="composer-help">
                    {!canSend && <span role="status">Messages can be sent once you rejoin the room.</span>}
                    {draft.length >= 1800 && <span>{draft.length}/2000</span>}
                  </div>
                )}
              </div>
            </form>
          )}
          {mode !== 'text' && !canSend && (
            <p className="composer-help" role="status">Messages can be sent once you rejoin the room.</p>
          )}
        </div>
      </div>
    </>
  )
}

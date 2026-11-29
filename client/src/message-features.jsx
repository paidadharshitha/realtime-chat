import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BarChart3, Check, Ellipsis, Pin, Plus, Reply, Search, Star, Trash2, X } from 'lucide-react'
import { request } from './api.js'
import { mergePanelMessage } from './chat-state.js'
import { canDeleteMessage, messagePreview, preparePoll, visibleMessages } from './message-features.js'
import { InlineError } from './ui.jsx'
import { VoiceMessage } from './voice-message.jsx'

const reactions = [
  ['👍', 'Thumbs up'], ['❤️', 'Heart'], ['😂', 'Laugh'], ['🎉', 'Celebrate'], ['😮', 'Surprised'], ['😢', 'Sad'], ['🔥', 'Fire'],
]
const resultDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function ReplyQuote({ message, clear }) {
  return (
    <div className="reply-quote">
      <Reply size={15} aria-hidden="true" />
      <div className="reply-quote-text">
        <strong>{clear ? 'Replying to ' : ''}{message.sender.displayName}</strong>
        <span>{messagePreview(message)}</span>
      </div>
      {clear && (
        <button type="button" className="message-icon-button" onClick={clear} aria-label="Cancel reply">
          <X size={17} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

export function DeleteMessageDialog({ remove, cancel, done }) {
  const dialog = useRef(null)
  const cancelButton = useRef(null)
  const inFlight = useRef(false)
  const id = useId()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  useLayoutEffect(() => {
    const element = dialog.current
    element.showModal()
    cancelButton.current?.focus()
    return () => element.close()
  }, [])

  async function confirm(event) {
    event.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError('')
    try {
      await remove()
      done()
    } catch (failure) {
      setError(failure.message || 'Relay could not delete the message.')
      setPending(false)
    } finally {
      inFlight.current = false
    }
  }

  return (
    <dialog
      className="workspace-dialog message-delete-dialog"
      ref={dialog}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onCancel={(event) => {
        event.preventDefault()
        if (!inFlight.current) cancel()
      }}
    >
      <form className="workspace-dialog-content" onSubmit={confirm}>
        <header className="workspace-dialog-heading">
          <h2 id={`${id}-title`}>Delete message?</h2>
        </header>
        <p className="workspace-dialog-note" id={`${id}-description`}>This will permanently remove the message for everyone in the conversation.</p>
        {error && <p className="message-feature-error" role="alert">{error}</p>}
        <div className="message-delete-actions">
          <button type="button" className="secondary-button" ref={cancelButton} disabled={pending} onClick={cancel}>Cancel</button>
          <button type="submit" className="primary-button message-delete-confirm" aria-disabled={pending}>
            <Trash2 size={16} aria-hidden="true" /> {pending ? 'Deleting…' : 'Delete for everyone'}
          </button>
        </div>
        <p className="sr-only" role="status">{pending ? 'Deleting message…' : ''}</p>
      </form>
    </dialog>
  )
}

function Poll({ poll, userId, onVote, busy }) {
  const total = poll.totalVotes ?? 0
  return (
    <div className="message-poll" role="group" aria-label="Poll">
      <p className="message-poll-title"><BarChart3 size={16} aria-hidden="true" /> {poll.question}</p>
      <div className="message-poll-options">
        {poll.options.map((option, index) => {
          const pending = typeof option === 'string'
          const votes = pending ? [] : option.voterIds || []
          const chosen = votes.includes(userId)
          const label = pending ? option : option.text
          return (
            <button
              type="button"
              key={pending ? index : option.id}
              className="message-poll-option"
              style={{ '--vote-share': `${total ? 100 * votes.length / total : 0}%` }}
              disabled={pending || busy || !onVote}
              aria-pressed={chosen}
              onClick={() => { if (!chosen) onVote(option.id) }}
            >
              <span>{chosen && <Check size={15} aria-hidden="true" />} {label}</span>
              <span aria-label={`${votes.length} ${votes.length === 1 ? 'vote' : 'votes'}`}>{votes.length}</span>
            </button>
          )
        })}
      </div>
      <p className="message-poll-total">{total} {total === 1 ? 'vote' : 'votes'}</p>
    </div>
  )
}

function SeenBy({ seenBy }) {
  if (!seenBy?.length) return null
  const names = seenBy.map(({ displayName }) => displayName)
  return (
    <p className="message-seen" title={`Seen by ${names.join(', ')}`}>
      <Check size={13} aria-hidden="true" /> Seen by {names.slice(0, 2).join(', ')}
      {names.length > 2 && ` +${names.length - 2}`}
    </p>
  )
}

export function RichMessage({
  message, token, user, controls, starred, onReply, onDelete, onUpdated,
  readMarker = false, starOnly = false, children,
}) {
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const toggle = useRef(null)
  const actionsId = useId()
  const canonical = !message.status
  const canVote = canonical && !starOnly
  const reactionMap = new Map((message.reactions || []).map(({ emoji, userIds }) => [emoji, userIds]))
  const userId = user?.id

  async function act(name, ...args) {
    const action = controls.current?.[name]
    if (inFlight.current || !action) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      const result = await action(message.id, ...args)
      onUpdated?.(name, message.id, result)
    } catch (failure) {
      setError(failure.message || 'Relay could not update the message.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  function reactionButton([emoji, name], showCount) {
    const voters = reactionMap.get(emoji) || []
    const active = voters.includes(userId)
    return (
      <button
        key={emoji}
        type="button"
        className="message-reaction-button"
        aria-pressed={active}
        aria-label={showCount ? `${name}, ${voters.length} ${voters.length === 1 ? 'reaction' : 'reactions'}` : name}
        title={name}
        disabled={busy || !canonical || starOnly}
        onClick={() => act('react', emoji, !active)}
      >
        <span aria-hidden="true">{emoji}</span>
        {showCount && <span aria-hidden="true">{voters.length}</span>}
      </button>
    )
  }

  function collapse(event) {
    if (event.key !== 'Escape' || !expanded) return
    event.stopPropagation()
    setExpanded(false)
    toggle.current?.focus()
  }

  return (
    <div onKeyDown={collapse}>
      <div className="rich-message-line">
        <div className="rich-message-content" data-read-message={readMarker && canonical ? message.id : undefined}>
          {children}
          {message.pinned && (
            <p className="message-pinned"><Pin size={13} aria-hidden="true" /> Pinned</p>
          )}
          {message.replyTo && <ReplyQuote message={message.replyTo} />}
          {message.type === 'poll' && message.poll ? (
            <Poll poll={message.poll} userId={userId} busy={busy} onVote={canVote ? (id) => act('vote', id) : null} />
          ) : message.type === 'voice' && message.voice ? (
            <VoiceMessage voice={message.voice} token={token} />
          ) : (
            <p className="message-text">{messagePreview(message)}</p>
          )}
        </div>
        {canonical && (
          <button
            ref={toggle}
            type="button"
            className="message-icon-button message-action-toggle"
            aria-label={`Message actions for ${message.sender.displayName}`}
            aria-controls={expanded ? actionsId : undefined}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {starred && <Star className="message-star-indicator" size={12} fill="currentColor" aria-hidden="true" />}
            <Ellipsis size={19} aria-hidden="true" />
          </button>
        )}
      </div>
      {reactionMap.size > 0 && (
        <div className="message-reactions" role="group" aria-label="Reactions">
          {reactions.filter(([emoji]) => reactionMap.get(emoji)?.length).map((reaction) => reactionButton(reaction, true))}
        </div>
      )}
      {canonical && message.sender.id === userId && <SeenBy seenBy={message.seenBy} />}
      {expanded && (
        <div className="message-actions" id={actionsId} role="group" aria-label="Message actions">
          <div className="message-action-group">
            {onReply && (
              <button type="button" className="message-tool-button" onClick={() => { setExpanded(false); onReply(message) }}>
                <Reply size={15} aria-hidden="true" /> Reply
              </button>
            )}
            {!starOnly && (
              <button type="button" className="message-tool-button" disabled={busy} onClick={() => act('setPinned', !message.pinned)}>
                <Pin size={15} aria-hidden="true" /> {message.pinned ? 'Unpin' : 'Pin'}
              </button>
            )}
            <button type="button" className="message-tool-button" disabled={busy} onClick={() => act('setStarred', !starred)}>
              <Star size={15} aria-hidden="true" /> {starred ? 'Unstar' : 'Star'}
            </button>
            {canDeleteMessage(message, userId) && (
              <button
                type="button"
                className="message-tool-button message-delete-action"
                aria-haspopup="dialog"
                disabled={busy}
                onClick={(event) => onDelete(message.id, event.currentTarget)}
              >
                <Trash2 size={15} aria-hidden="true" /> Delete for everyone
              </button>
            )}
          </div>
          {!starOnly && (
            <div className="message-reactions" role="group" aria-label="React with emoji">
              {reactions.map((reaction) => reactionButton(reaction, false))}
            </div>
          )}
        </div>
      )}
      {error && <p className="message-feature-error" role="alert">{error}</p>}
    </div>
  )
}

const panels = {
  search: { label: 'Search', title: 'Search this room', icon: Search },
  pins: { label: 'Pins', title: 'Pinned messages', icon: Pin, description: 'Everyone in this room can see and change these pins.' },
  stars: { label: 'Starred', title: 'Your starred messages', icon: Star, description: 'Only you can see your stars.' },
}

function MessagePanel({ type, room, token, user, chat, close, panelId, onReply, onDelete, jumpToMessage }) {
  const { title, description } = panels[type]
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [result, setResult] = useState({ messages: [], nextCursor: null, loading: true, error: '' })
  const control = useRef(null)
  const { deletedMessages } = chat
  const currentDeletions = useRef(deletedMessages)
  const initialFocus = useRef(null)
  const closeButton = useRef(null)
  const canonical = useMemo(() => new Map(chat.conversation.messages.map((message) => [message.id, message])), [chat.conversation.messages])
  const starred = useMemo(() => new Set(chat.starredIds || []), [chat.starredIds])
  const pinRevision = type === 'pins' ? chat.conversation.pinRevision : 0
  const { generation, latestMessageUpdates } = chat.conversation
  const starsKey = type === 'stars' ? [...starred].sort().join(',') : ''

  const load = useCallback(async (search, before = null) => {
    control.current?.abort()
    const controller = new AbortController()
    control.current = controller
    setResult((current) => ({
      messages: before ? current.messages : [],
      nextCursor: before,
      loading: true,
      error: '',
    }))
    const roomPath = `/rooms/${encodeURIComponent(room.id)}`
    const parameters = new URLSearchParams()
    if (search) parameters.set('q', search)
    if (before) parameters.set('before', before)
    const path = type === 'stars' ? '/stars' : `${roomPath}/${type}`
    const suffix = parameters.size ? `?${parameters}` : ''
    try {
      const data = await request(`${path}${suffix}`, { token, signal: controller.signal })
      if (controller.signal.aborted) return
      const deletions = currentDeletions.current
      setResult((current) => ({
        messages: visibleMessages(before ? [...current.messages, ...data.messages] : data.messages, deletions),
        nextCursor: data.nextCursor || null,
        loading: false,
        error: '',
      }))
    } catch (failure) {
      if (!controller.signal.aborted) {
        setResult((current) => ({ ...current, loading: false, error: failure.message || 'Relay could not load these messages.' }))
      }
    } finally {
      if (control.current === controller) control.current = null
    }
  }, [room.id, token, type])

  useLayoutEffect(() => {
    if (type === 'search') initialFocus.current?.focus()
    else closeButton.current?.focus()
    return () => control.current?.abort()
  }, [type])

  useLayoutEffect(() => {
    currentDeletions.current = deletedMessages
    if (deletedMessages?.size) {
      setResult((current) => ({ ...current, messages: visibleMessages(current.messages, deletedMessages) }))
    }
  }, [deletedMessages])

  useEffect(() => {
    if (type !== 'search' || submitted) void load(submitted)
  }, [load, generation, pinRevision, starsKey, submitted, type])

  function submit(event) {
    event.preventDefault()
    const next = query.trim()
    if (!next) return
    if (next === submitted) void load(next)
    else setSubmitted(next)
  }

  function onUpdated(action, messageId, updated) {
    if (type === 'stars' && action === 'setStarred' && updated?.starred === false) {
      setResult((current) => ({
        ...current,
        messages: current.messages.filter(({ id }) => id !== messageId),
      }))
    }
  }

  function replyFromPanel(message) {
    close({ restoreFocus: false })
    onReply(message)
  }

  const merged = result.messages.map((message) => {
    const fresh = canonical.get(message.id) || latestMessageUpdates.get(message.id)
    return mergePanelMessage(message, fresh, chat.conversation)
  })
  const messages = visibleMessages(merged, deletedMessages).filter((message) => type !== 'pins' || message.pinned)
  const searched = type !== 'search' || Boolean(submitted)
  const emptyText = { pins: 'No pinned messages yet.', stars: 'You haven’t starred any messages yet.', search: 'No messages match your search.' }

  return (
    <section
      className="message-panel"
      id={panelId}
      aria-labelledby={`${panelId}-title`}
      onKeyDown={(event) => { if (event.key === 'Escape') close() }}
    >
      <div className="message-panel-heading">
        <div>
          <h2 id={`${panelId}-title`}>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        <button ref={closeButton} type="button" className="message-icon-button" aria-label={`Close ${panels[type].label.toLowerCase()}`} onClick={() => close()}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      {type === 'search' && (
        <form className="message-search-form" onSubmit={submit}>
          <input
            ref={initialFocus}
            type="search"
            maxLength={100}
            aria-label="Search messages in this room"
            placeholder="Search messages"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button className="secondary-button" type="submit" disabled={!query.trim()}>Search</button>
        </form>
      )}
      {searched && (
        <div className="message-panel-results" aria-busy={result.loading}>
          {messages.length > 0 && (
            <ol>
              {messages.map((message) => {
                const otherRoom = message.room && message.room.id !== room.id
                return (
                  <li key={message.id}>
                    <RichMessage
                      message={message}
                      token={token}
                      user={user}
                      controls={chat.controls}
                      starred={type === 'stars' || starred.has(message.id)}
                      starOnly={Boolean(otherRoom)}
                      onReply={otherRoom ? null : replyFromPanel}
                      onDelete={onDelete}
                      onUpdated={onUpdated}
                    >
                      <div className="message-meta">
                        <strong>{message.sender.displayName}</strong>
                        <time dateTime={message.createdAt}>{resultDate.format(new Date(message.createdAt))}</time>
                      </div>
                    </RichMessage>
                    {otherRoom ? (
                      <button type="button" className="text-action message-result-jump" onClick={() => chat.controls.current?.selectRoom(message.room.id)}>
                        Open {message.room.name}
                      </button>
                    ) : canonical.has(message.id) && (
                      <button type="button" className="text-action message-result-jump" onClick={() => jumpToMessage(message.id)}>
                        Show in conversation
                      </button>
                    )}
                  </li>
                )
              })}
            </ol>
          )}
          {result.loading && <p className="message-panel-note" role="status">Loading messages…</p>}
          {result.error && <InlineError message={result.error} action={() => load(submitted, result.nextCursor)} />}
          {!result.loading && !result.error && !messages.length && <p className="message-panel-note" role="status">{emptyText[type]}</p>}
          {!result.loading && !result.error && result.nextCursor && (
            <button type="button" className="secondary-button message-panel-more" onClick={() => load(submitted, result.nextCursor)}>Load more</button>
          )}
        </div>
      )}
    </section>
  )
}

export function ConversationTools(props) {
  const [type, setType] = useState(null)
  const tabs = useRef({})
  const panelId = useId()

  function close({ restoreFocus = true } = {}) {
    setType(null)
    if (restoreFocus) tabs.current[type]?.focus()
  }

  function toolButton(id) {
    const { label, icon: Icon } = panels[id]
    return (
      <button
        type="button"
        ref={(element) => { tabs.current[id] = element }}
        className="message-tool-button"
        aria-expanded={type === id}
        aria-controls={type === id ? panelId : undefined}
        onClick={() => { if (type === id) close(); else setType(id) }}
      >
        <Icon size={16} aria-hidden="true" /> {label}
      </button>
    )
  }

  return (
    <div className="message-toolbar-area">
      <div className="message-toolbar" role="group" aria-label="Conversation tools">
        {toolButton('search')}
        <div className="message-toolbar-saved">
          {toolButton('pins')}
          {toolButton('stars')}
        </div>
      </div>
      {type && <MessagePanel key={type} type={type} panelId={panelId} close={close} {...props} />}
    </div>
  )
}

export function PollComposer({ canSend, close, sendPoll }) {
  const [question, setQuestion] = useState('')
  const [options, setOptions] = useState(['', ''])
  const [checked, setChecked] = useState(false)
  const firstInput = useRef(null)
  const formId = useId()
  const poll = preparePoll(question, options)

  useLayoutEffect(() => { firstInput.current?.focus() }, [])

  return (
    <form className="poll-composer" onSubmit={(event) => {
      event.preventDefault()
      setChecked(true)
      if (canSend && poll) sendPoll(poll)
    }}>
      <div className="poll-composer-heading">
        <h2>Create a poll</h2>
        <button type="button" className="message-icon-button" onClick={close} aria-label="Cancel poll">
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="poll-fields">
        <label htmlFor={`${formId}-question`}>Question</label>
        <input
          id={`${formId}-question`}
          ref={firstInput}
          maxLength={200}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
        />
        {options.map((option, index) => (
          <div className="poll-option-field" key={index}>
            <label htmlFor={`${formId}-option-${index}`}>Option {index + 1}</label>
            <input
              id={`${formId}-option-${index}`}
              maxLength={80}
              value={option}
              onChange={(event) => {
                const value = event.target.value
                setOptions(options.map((entry, position) => position === index ? value : entry))
              }}
            />
            {options.length > 2 && (
              <button
                type="button"
                className="message-icon-button"
                aria-label={`Remove option ${index + 1}`}
                onClick={() => setOptions(options.filter((_, position) => position !== index))}
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
      </div>
      {checked && !poll && <p className="message-feature-error" role="alert">Enter a question and fill in each option with a different answer.</p>}
      <div className="poll-composer-actions">
        {options.length < 6 && (
          <button type="button" className="message-tool-button" onClick={() => setOptions([...options, ''])}>
            <Plus size={16} aria-hidden="true" /> Add option
          </button>
        )}
        <button className="primary-button" type="submit" disabled={!canSend}>Send poll</button>
      </div>
    </form>
  )
}

import React, { useState } from 'react'
import {
  Activity, ArrowRight, CircleAlert, Hash, LogOut, MessageCircle, Plus, UserPlus, Users, X,
} from 'lucide-react'
import { directParticipant } from './chat-state.js'

export function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark"><Activity aria-hidden="true" size={23} strokeWidth={2.5} /></span>
      <span>Relay</span>
    </div>
  )
}

export function Avatar({ user, online, size = 'standard' }) {
  const parts = user.displayName.trim().split(/\s+/)
  const initials = parts.length > 1
    ? (Array.from(parts[0])[0] || '') + (Array.from(parts.at(-1))[0] || '')
    : Array.from(parts[0]).slice(0, 2).join('')
  const color = Array.from(user.id).reduce((total, character) => total + character.codePointAt(0), 0) % 5
  return (
    <span className={`avatar avatar--${size} avatar--${color}`} aria-hidden="true">
      {initials.toUpperCase()}
      {online && <span className="avatar-online" />}
    </span>
  )
}

export function InlineError({ message, action, actionLabel = 'Retry' }) {
  return (
    <div className="inline-error" role="status">
      <CircleAlert size={16} aria-hidden="true" />
      <span>{message}</span>
      {action && <button className="text-action" type="button" onClick={action}>{actionLabel}</button>}
    </div>
  )
}

const entryModes = [
  { id: 'guest', label: 'Guest', title: 'Join Relay', action: 'Join chat', busy: 'Joining…' },
  { id: 'login', label: 'Sign in', title: 'Sign in to Relay', action: 'Sign in', busy: 'Signing in…' },
  { id: 'signup', label: 'Create account', title: 'Create an account', action: 'Create account', busy: 'Creating…' },
]

export function CredentialsForm({ mode, submit, displayName = '', busyChanged }) {
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const id = React.useId()
  const { action, busy } = entryModes.find(({ id }) => id === mode)
  const signup = mode === 'signup'

  async function handleSubmit(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const body = {}
    if (mode !== 'login') body.displayName = String(form.get('displayName')).trim()
    if (mode !== 'guest') {
      body.username = String(form.get('username')).trim()
      body.password = String(form.get('password'))
    }
    if (mode !== 'login' && (body.displayName.length < 2 || body.displayName.length > 32)) {
      setError('Enter a display name between 2 and 32 characters.')
      event.currentTarget.elements.displayName.focus()
      return
    }
    if (mode !== 'guest' && !/^[a-zA-Z0-9_]{3,24}$/.test(body.username)) {
      setError('Enter a username with 3–24 letters, digits or underscores.')
      event.currentTarget.elements.username.focus()
      return
    }
    if (mode !== 'guest' && (!body.password || (signup && body.password.length < 10))) {
      setError(signup ? 'Enter a password with at least 10 characters.' : 'Enter your password.')
      event.currentTarget.elements.password.focus()
      return
    }
    setSubmitting(true)
    busyChanged?.(true)
    setError('')
    try {
      await submit(body)
    } catch (issue) {
      setError(issue.message)
    } finally {
      setSubmitting(false)
      busyChanged?.(false)
    }
  }

  return (
    <form className="entry-form" onSubmit={handleSubmit} onChange={() => setError('')} noValidate>
      {mode !== 'login' && (
        <>
          <label htmlFor={`${id}-display`}>Display name</label>
          <input id={`${id}-display`} name="displayName" autoComplete="nickname"
            defaultValue={displayName} disabled={submitting} maxLength={32} placeholder="Your name" required />
        </>
      )}
      {mode !== 'guest' && (
        <>
          <label htmlFor={`${id}-username`}>Username</label>
          <input id={`${id}-username`} name="username" autoComplete="username" autoCapitalize="none"
            spellCheck={false} disabled={submitting} maxLength={24} required />
          {signup && <p className="field-hint">3–24 letters, digits or underscores.</p>}
          <label htmlFor={`${id}-password`}>Password</label>
          <input id={`${id}-password`} name="password" type="password" autoComplete={signup ? 'new-password' : 'current-password'}
            disabled={submitting} maxLength={128} required />
          {signup && <p className="field-hint">Use at least 10 characters.</p>}
        </>
      )}
      {error && <InlineError message={error} />}
      <button className="primary-button entry-submit" type="submit" disabled={submitting}>
        {submitting ? busy : action}
        <ArrowRight size={17} aria-hidden="true" />
      </button>
    </form>
  )
}

export function Entry({ state, notice, retry, startOver, authenticate }) {
  const [mode, setMode] = useState('guest')
  const [busy, setBusy] = useState(false)
  const { title } = entryModes.find(({ id }) => id === mode)

  return (
    <main className="entry">
      <section className="entry-brand">
        <Brand />
        <div className="entry-rings" aria-hidden="true">
          <div className="entry-ring entry-ring--outer" />
          <div className="entry-ring entry-ring--middle" />
          <div className="entry-ring entry-ring--inner" />
          <Activity size={104} strokeWidth={1.2} />
        </div>
        <p>Public rooms and personal chats.</p>
      </section>
      <section className="entry-content" aria-labelledby="entry-title">
        <div className="entry-form-panel">
          {state === 'checking' ? (
            <>
              <h1 id="entry-title">Opening Relay</h1>
              <p role="status">Restoring your session…</p>
            </>
          ) : state === 'restore-error' ? (
            <>
              <h1 id="entry-title">Resume your session</h1>
              <InlineError message={notice} />
              <button className="primary-button entry-submit" type="button" onClick={retry}>Try again <ArrowRight size={17} aria-hidden="true" /></button>
              <button className="text-action entry-reset" type="button" onClick={startOver}>Return to sign-in options</button>
            </>
          ) : (
            <>
              <h1 id="entry-title">{title}</h1>
              <div className="entry-modes" role="group" aria-label="Ways to join Relay">
                {entryModes.map(({ id, label }) => (
                  <button key={id} className="entry-mode" type="button" aria-pressed={mode === id}
                    disabled={busy} onClick={() => setMode(id)}>{label}</button>
                ))}
              </div>
              {notice && <InlineError message={notice} />}
              <CredentialsForm key={mode} mode={mode} submit={(body) => authenticate(mode, body)} busyChanged={setBusy} />
              {mode === 'guest' && <p className="entry-note">Guests can join public rooms.</p>}
            </>
          )}
        </div>
      </section>
    </main>
  )
}

export function RoomSidebar({ user, chat, leave, close, select, openCreate, openDirect, openUpgrade }) {
  const [leaving, setLeaving] = useState(false)
  const [leaveError, setLeaveError] = useState('')

  async function signOut() {
    setLeaving(true)
    setLeaveError('')
    try {
      await leave()
    } catch (error) {
      setLeaveError(error.message)
    } finally {
      setLeaving(false)
    }
  }

  const publicRooms = chat.rooms.filter((room) => room.type !== 'direct')
  const personalRooms = chat.rooms.filter((room) => room.type === 'direct').sort((left, right) => {
    const leftActivity = left.lastMessageAt || left.createdAt
    const rightActivity = right.lastMessageAt || right.createdAt
    return rightActivity.localeCompare(leftActivity) || left.name.localeCompare(right.name)
  })

  function roomLinks(rooms, Icon) {
    return (
      <ul className="room-list">
        {rooms.map((room) => {
          const username = directParticipant(room, user.id)?.username
          return (
            <li key={room.id}>
              <button
                type="button"
                className="room-link"
                aria-current={chat.conversation.roomId === room.id ? 'true' : undefined}
                onClick={() => { select(room.id); close?.() }}
                title={username ? `${room.name} (@${username})` : room.name}
              >
                <Icon size={17} aria-hidden="true" />
                <span className="room-link-label">
                  <span>{room.name}</span>
                  {username && <span className="room-link-username">@{username}</span>}
                </span>
                {room.unreadCount > 0 && (
                  <span className="room-unread" aria-label={`${room.unreadCount} unread messages`}>
                    {room.unreadCount > 99 ? '99+' : room.unreadCount}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
    )
  }

  return (
    <aside className="sidebar" aria-label="Relay rooms">
      <div className="sidebar-top">
        <Brand />
        {close && <button type="button" className="icon-button sidebar-close" aria-label="Close rooms" onClick={close}><X size={20} aria-hidden="true" /></button>}
      </div>
      <nav className="room-nav" aria-label="Conversations">
        <div className="sidebar-section-heading">
          <h2>Public rooms</h2>
          {!user.isGuest && (
            <button type="button" className="icon-button add-room" onClick={openCreate}
              aria-label="Create a room" title="Create a room" aria-haspopup="dialog">
              <Plus size={18} aria-hidden="true" />
            </button>
          )}
        </div>
        {chat.roomsError && <InlineError message={chat.roomsError} action={() => chat.controls.current?.refreshRooms()} />}
        {chat.roomsLoading && !chat.rooms.length && <p className="sidebar-note" role="status">Loading rooms…</p>}
        {!chat.roomsLoading && !chat.roomsError && !publicRooms.length && (
          <p className="sidebar-note">No public rooms yet.</p>
        )}
        {roomLinks(publicRooms, Hash)}
        <div className="sidebar-section-heading sidebar-section-heading--personal">
          <h2>Personal chats</h2>
          {!user.isGuest && (
            <button type="button" className="icon-button add-room" onClick={openDirect}
              aria-label="New personal chat" title="New personal chat" aria-haspopup="dialog">
              <Plus size={18} aria-hidden="true" />
            </button>
          )}
        </div>
        {user.isGuest ? (
          <p className="sidebar-note">Create an account to start personal chats and public rooms.</p>
        ) : (
          <>
            {roomLinks(personalRooms, MessageCircle)}
            {!chat.roomsLoading && !chat.roomsError && !personalRooms.length && (
              <p className="sidebar-note">No personal chats yet.</p>
            )}
          </>
        )}
      </nav>
      <div className="sidebar-account">
        {leaveError && <InlineError message={leaveError} />}
        <div className="sidebar-profile">
          <Avatar user={user} />
          <div className="sidebar-person">
            <strong title={user.displayName}>{user.displayName}</strong>
            <span>{user.isGuest ? 'Guest' : `@${user.username}`}</span>
          </div>
          <button className="icon-button leave-button" type="button" onClick={signOut} disabled={leaving}
            aria-label={user.isGuest ? 'Leave chat' : 'Sign out'} title={user.isGuest ? 'Leave chat' : 'Sign out'}>
            <LogOut size={18} aria-hidden="true" />
          </button>
        </div>
        {user.isGuest && (
          <button className="secondary-button upgrade-button" type="button" onClick={openUpgrade} aria-haspopup="dialog">
            <UserPlus size={16} aria-hidden="true" />
            Create account
          </button>
        )}
      </div>
    </aside>
  )
}

export function MemberRoster({ members, userId, loading, error, retry, close }) {
  const byName = (left, right) => left.displayName.localeCompare(right.displayName)
  const online = members.filter((member) => member.online).sort(byName)
  const offline = members.filter((member) => !member.online).sort(byName)

  function group(label, people) {
    if (!people.length) return null
    return (
      <section className="member-group" aria-label={label} key={label}>
        <h3>{label} <span>{people.length}</span></h3>
        <ul>
          {people.map((member) => (
            <li className="member-row" key={member.id}>
              <Avatar user={member} online={member.online} size="small" />
              <span className="member-name" title={member.displayName}>{member.displayName}</span>
              {member.id === userId && <span className="member-you">(you)</span>}
            </li>
          ))}
        </ul>
      </section>
    )
  }

  return (
    <aside className="members" aria-label="Members">
      <div className="members-heading">
        <Users size={19} aria-hidden="true" />
        <h2>Members</h2>
        {close && <button type="button" className="icon-button member-close" aria-label="Close members" onClick={close}><X size={20} aria-hidden="true" /></button>}
      </div>
      <div className="members-body">
        {error && <InlineError message={error} action={retry} />}
        {loading && !members.length && <p className="members-note" role="status">Loading members…</p>}
        {!loading && !error && !members.length && <p className="members-note">No members yet.</p>}
        {group('Online', online)}
        {group('Offline', offline)}
      </div>
    </aside>
  )
}

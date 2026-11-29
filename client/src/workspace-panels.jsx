import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import { Avatar, CredentialsForm, InlineError } from './ui.jsx'

function WorkspaceDialog({ title, children, close, busy = false }) {
  const id = useId()
  const dialog = useRef(null)

  useLayoutEffect(() => {
    const element = dialog.current
    element.showModal()
    return () => element.close()
  }, [])

  return (
    <dialog
      className="workspace-dialog"
      ref={dialog}
      aria-labelledby={id}
      onCancel={(event) => { event.preventDefault(); if (!busy) close() }}
      onClick={(event) => { if (event.target === event.currentTarget && !busy) close() }}
    >
      <section className="workspace-dialog-content">
        <header className="workspace-dialog-heading">
          <h2 id={id}>{title}</h2>
          <button type="button" className="icon-button" onClick={close} disabled={busy} aria-label="Close">
            <X size={19} aria-hidden="true" />
          </button>
        </header>
        {children}
      </section>
    </dialog>
  )
}

function AccountPicker({ label, actionLabel, directory, select, exclude, busy }) {
  const { search, presenceKey } = directory
  const id = useId()
  const input = useRef(null)
  const hasRequested = useRef(false)
  const [query, setQuery] = useState('')
  const [searchAttempt, setSearchAttempt] = useState(0)
  const [results, setResults] = useState(null)
  const term = query.trim().replace(/^@/, '')

  useEffect(() => {
    const controller = new AbortController()
    async function lookup() {
      try {
        const { users } = await search(term, controller.signal)
        if (!controller.signal.aborted) setResults({ term, searchAttempt, presenceKey, users })
      } catch (error) {
        if (!controller.signal.aborted) setResults({ term, searchAttempt, presenceKey, error: error.message })
      }
    }
    const debounce = hasRequested.current || Boolean(term)
    hasRequested.current = true
    const timeout = debounce ? setTimeout(lookup, 150) : undefined
    if (!debounce) void lookup()
    return () => {
      clearTimeout(timeout)
      controller.abort()
    }
  }, [search, term, searchAttempt, presenceKey])

  const displayed = results?.term === term && results.searchAttempt === searchAttempt && results.presenceKey === presenceKey
    ? results : null
  const users = displayed?.users
    ?.filter((user) => user.username && !user.isGuest && !exclude.includes(user.id))
    .sort((left, right) => Number(Boolean(right.online)) - Number(Boolean(left.online)))

  return (
    <div className="account-picker">
      <label htmlFor={id}>{label}</label>
      <div className="account-search">
        <Search size={17} aria-hidden="true" />
        <input ref={input} id={id} type="search" value={query} placeholder="Name or username" maxLength={100}
          onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault()
          }} disabled={busy} autoComplete="off" />
      </div>
      {!displayed && <p className="field-hint" role="status">Searching accounts…</p>}
      {displayed?.error && (
        <InlineError message={displayed.error} action={() => setSearchAttempt((current) => current + 1)} />
      )}
      {users && !users.length && <p className="field-hint" role="status">No matching accounts.</p>}
      {users?.length > 0 && (
        <ul className="account-results">
          {users.map((user) => (
            <li key={user.id}>
              <button type="button" className="account-choice" disabled={busy}
                onClick={() => { input.current?.focus(); select(user) }}
                aria-label={`${actionLabel} ${user.displayName}, @${user.username}, ${user.online ? 'online' : 'offline'}`}>
                <AccountSummary user={user} showPresence />
                <span className={`account-presence${user.online ? ' account-presence--online' : ''}`}>
                  {user.online ? 'Online' : 'Offline'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function AccountSummary({ user, showPresence }) {
  return (
    <>
      <Avatar user={user} online={showPresence && user.online} size="small" />
      <span className="account-name">
        <strong>{user.displayName}</strong>
        <span>@{user.username}</span>
      </span>
    </>
  )
}

const roomDetailsError = 'Use 2–40 characters for the room name and up to 160 for the description.'
const roomCapacity = 200

function readRoomDetails(form) {
  const data = new FormData(form)
  const name = String(data.get('name')).trim()
  const description = String(data.get('description')).trim()
  if (name.length < 2 || name.length > 40 || description.length > 160) return null
  return { name, description }
}

function RoomFields({ room, busy }) {
  const id = useId()
  return (
    <>
      <label htmlFor={`${id}-name`}>Room name</label>
      <input id={`${id}-name`} name="name" defaultValue={room?.name} maxLength={40} disabled={busy} autoFocus={!room} required />
      <label htmlFor={`${id}-description`}>Description <span className="field-hint">(optional)</span></label>
      <textarea id={`${id}-description`} name="description" rows={2} maxLength={160}
        defaultValue={room?.description} disabled={busy} />
    </>
  )
}

export function CreateRoomPanel({ directory, create, userId, close }) {
  const [selected, setSelected] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const memberIds = selected.map(({ id }) => id)

  async function submit(event) {
    event.preventDefault()
    const details = readRoomDetails(event.currentTarget)
    if (!details) {
      setError(roomDetailsError)
      event.currentTarget.elements.name.focus()
      return
    }
    setError('')
    setBusy(true)
    try {
      await create({ ...details, memberIds })
      close()
    } catch (issue) {
      setError(issue.message)
    } finally {
      setBusy(false)
    }
  }

  function select(user) {
    setSelected((current) => current.length >= roomCapacity - 1 || current.some(({ id }) => id === user.id)
      ? current
      : [...current, user])
  }

  return (
    <WorkspaceDialog title="Create a room" close={close} busy={busy}>
      <p className="workspace-dialog-note">Public room · anyone can join</p>
      <form className="entry-form settings-form create-room-form" onSubmit={submit} noValidate>
        <RoomFields busy={busy} />
        {selected.length > 0 && (
          <ul className="account-selection" aria-label="Selected members">
            {selected.map((user) => (
              <li key={user.id}>
                <span title={`${user.displayName} (@${user.username})`}>@{user.username}</span>
                <button className="icon-button" type="button" aria-label={`Remove ${user.displayName}, @${user.username}`}
                  disabled={busy} onClick={() => setSelected((current) => current.filter(({ id }) => id !== user.id))}>
                  <X size={15} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {memberIds.length < roomCapacity - 1 ? (
          <AccountPicker label="Add members (optional)" actionLabel="Select" directory={directory}
            select={select} exclude={[userId, ...memberIds]} busy={busy} />
        ) : <p className="field-hint">This room has reached the 200-member limit.</p>}
        {error && <InlineError message={error} />}
        <button className="primary-button" type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create room'}</button>
      </form>
    </WorkspaceDialog>
  )
}

export function DirectPicker({ directory, create, userId, close }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function select({ id }) {
    setBusy(true)
    setError('')
    try {
      await create(id)
      close()
    } catch (issue) {
      setError(issue.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <WorkspaceDialog title="New personal chat" close={close} busy={busy}>
      <AccountPicker label="Find an account" actionLabel="Start a chat with" directory={directory}
        select={select} exclude={[userId]} busy={busy} />
      {error && <InlineError message={error} />}
    </WorkspaceDialog>
  )
}

export function UpgradePanel({ user, upgrade, close }) {
  const [busy, setBusy] = useState(false)
  return (
    <WorkspaceDialog title="Create an account" close={close} busy={busy}>
      <p className="workspace-dialog-note">Keep your messages and use your username to sign in on another device.</p>
      <CredentialsForm mode="signup" displayName={user.displayName} busyChanged={setBusy}
        submit={async (body) => { await upgrade(body); close() }} />
    </WorkspaceDialog>
  )
}

export function RoomSettings({ room, userId, directory, update, setAdmin, setMember, close }) {
  const id = useId()
  const [working, setWorking] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [showAdminPicker, setShowAdminPicker] = useState(false)
  const busy = Boolean(working)
  const adminIds = room.adminIds || []
  const memberIds = room.memberIds || []
  const members = room.members || []

  async function perform(action, callback, confirmation) {
    setWorking(action)
    setError('')
    setStatus('')
    try {
      await callback()
      setStatus(confirmation)
    } catch (issue) {
      setError(issue.message)
    } finally {
      setWorking('')
    }
  }

  function save(event) {
    event.preventDefault()
    const details = readRoomDetails(event.currentTarget)
    if (!details) {
      setError(roomDetailsError)
      return
    }
    void perform('details', () => update(room.id, details), 'Room details saved.')
  }

  function changeAdmin(memberId, admin) {
    void perform('admins', () => setAdmin(room.id, memberId, admin), admin ? 'Room admin added.' : 'Room admin removed.')
  }

  function changeMember(memberId, member) {
    void perform('members', () => setMember(room.id, memberId, member), member ? 'Room member added.' : 'Room member removed.')
  }

  return (
    <WorkspaceDialog title="Room settings" close={close} busy={busy}>
      <p className="workspace-dialog-note">Public room · anyone can join</p>
      {room.sharedEditable && <p className="field-hint">Anyone with a Relay session can edit this room’s details.</p>}
      {room.canManage ? (
        <form className="entry-form settings-form" onSubmit={save} noValidate>
          <RoomFields room={room} busy={busy} />
          <button className="primary-button" type="submit" disabled={busy}>
            {working === 'details' ? 'Saving…' : 'Save changes'}
          </button>
        </form>
      ) : (
        <div className="room-details">
          <h3>{room.name}</h3>
          {room.description && <p>{room.description}</p>}
          <p className="field-hint">
            {room.ownerId ? 'Only this room’s owner and admins can edit its details.' : 'This room has no assigned owner. Its settings are read-only.'}
          </p>
        </div>
      )}
      {room.ownerId && (
        <section className="room-members-settings" aria-labelledby={`${id}-members`}>
          <h3 id={`${id}-members`}>Room members</h3>
          <ul className="room-member-list">
            {members.map((member) => {
              const owner = member.id === room.ownerId
              const admin = adminIds.includes(member.id)
              const role = owner ? 'Owner' : admin ? 'Admin' : 'Member'
              return (
                <li key={member.id}>
                  <AccountSummary user={member} />
                  <span className="account-role">{role}</span>
                  {!owner && admin && room.isOwner && (
                    <button type="button" className="secondary-button" onClick={() => changeAdmin(member.id, false)} disabled={busy}
                      aria-label={`Remove ${member.displayName}, @${member.username} as admin`}>Remove admin</button>
                  )}
                  {!owner && !admin && room.canManageMembers && (
                    <button type="button" className="secondary-button" onClick={() => changeMember(member.id, false)} disabled={busy}
                      aria-label={`Remove ${member.displayName}, @${member.username} from room`}>Remove</button>
                  )}
                </li>
              )
            })}
          </ul>
          {room.canManageMembers && (memberIds.length < roomCapacity ? (
            <AccountPicker label="Add a member" actionLabel="Add as member:" directory={directory}
              select={(member) => changeMember(member.id, true)} exclude={[userId, ...memberIds]} busy={busy} />
          ) : <p className="field-hint">This room has reached the 200-member limit.</p>)}
          {room.isOwner && (
            <details className="room-admin-picker" onToggle={(event) => setShowAdminPicker(event.currentTarget.open)}>
              <summary>Add an admin</summary>
              {showAdminPicker && (
                <AccountPicker label="Find an admin" actionLabel="Add as admin:" directory={directory}
                  select={(member) => changeAdmin(member.id, true)} exclude={[userId, room.ownerId, ...adminIds]} busy={busy} />
              )}
            </details>
          )}
        </section>
      )}
      {error && <InlineError message={error} />}
      {status && <p className="settings-status" role="status">{status}</p>}
    </WorkspaceDialog>
  )
}

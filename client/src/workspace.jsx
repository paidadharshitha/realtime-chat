import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Hash, Menu, MessageCircle, Pencil, Settings, Users } from 'lucide-react'
import { Conversation } from './conversation.jsx'
import { accountPresenceKey, directParticipant } from './chat-state.js'
import { InlineError, MemberRoster, RoomSidebar } from './ui.jsx'
import { useChat } from './use-chat.js'
import { CreateRoomPanel, DirectPicker, RoomSettings, UpgradePanel } from './workspace-panels.jsx'

function Drawer({ title, close, desktopQuery, side, children }) {
  const dialog = useRef(null)
  const id = useId()
  useLayoutEffect(() => {
    const element = dialog.current
    element.showModal()
    return () => element.close()
  }, [])
  useEffect(() => {
    const media = matchMedia(desktopQuery)
    if (media.matches) close()
    const check = (event) => { if (event.matches) close() }
    media.addEventListener('change', check)
    return () => media.removeEventListener('change', check)
  }, [close, desktopQuery])
  return (
    <dialog
      className={`drawer drawer--${side}`}
      ref={dialog}
      aria-labelledby={id}
      onCancel={(event) => { event.preventDefault(); close() }}
      onClick={(event) => { if (event.target === event.currentTarget) close() }}
    >
      <h2 id={id} className="sr-only">{title}</h2>
      {children}
    </dialog>
  )
}

const connectionLabels = {
  connected: 'Connected',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  disconnected: 'Disconnected',
}

export function Workspace({ session, leave, expire, upgrade }) {
  const chat = useChat(session, expire)
  const [panel, setPanel] = useState(null)
  const readEnabled = panel === null
  const [drafts, setDrafts] = useState({})
  const room = chat.rooms.find(({ id }) => id === chat.conversation.roomId)
  const showPanel = React.useCallback((nextPanel) => {
    chat.controls.current?.setReadEnabled(nextPanel === null)
    setPanel(nextPanel)
  }, [chat.controls])
  const close = React.useCallback(() => showPanel(null), [showPanel])
  const select = (roomId) => chat.controls.current?.selectRoom(roomId)
  const directory = {
    search: React.useCallback((query, signal) => chat.controls.current.findUsers(query, signal), [chat.controls]),
    presenceKey: React.useMemo(() => accountPresenceKey(chat.members), [chat.members]),
  }
  const sidebar = {
    chat,
    user: session.user,
    leave,
    select,
    openCreate: () => showPanel('create'),
    openDirect: () => showPanel('direct'),
    openUpgrade: () => showPanel('upgrade'),
  }
  const recipient = directParticipant(room, session.user.id)
  const subtitle = recipient?.username ? `@${recipient.username}` : room?.description
  const publicRoom = room && room.type !== 'direct'
  const ChannelIcon = room?.type === 'direct' ? MessageCircle : Hash
  const roster = {
    members: chat.members,
    userId: session.user.id,
    loading: chat.membersLoading,
    error: chat.membersError,
    retry: () => chat.controls.current?.refreshMembers(),
  }

  return (
    <div className="workspace">
      <div className="desktop-sidebar"><RoomSidebar {...sidebar} /></div>
      <main className="channel" aria-label={room ? `${room.name} chat` : 'Chat'}>
        <header className="channel-header">
          <button type="button" className="icon-button rooms-toggle" aria-label="Open rooms" aria-haspopup="dialog" onClick={() => showPanel('rooms')}>
            <Menu size={21} aria-hidden="true" />
          </button>
          <span className="channel-symbol"><ChannelIcon size={24} strokeWidth={1.9} aria-hidden="true" /></span>
          <div className="channel-heading">
            <div className="channel-title">
              <h1 title={room?.name}>{room?.name || 'Chat'}</h1>
              {publicRoom && room.canManage && (
                <button type="button" className="icon-button room-edit-toggle" aria-label="Edit room" title="Edit room"
                  aria-haspopup="dialog" onClick={() => showPanel('settings')}>
                  <Pencil size={16} aria-hidden="true" />
                </button>
              )}
            </div>
            {subtitle && <p title={subtitle}>{subtitle}</p>}
          </div>
          <div className={`connection connection--${chat.connection}`} role="status">
            <span className="status-dot" aria-hidden="true" />
            <span>{connectionLabels[chat.connection]}</span>
          </div>
          {publicRoom && !room.sharedEditable && (
            <button type="button" className="icon-button room-settings-toggle" aria-label="Room settings" title="Room settings"
              aria-haspopup="dialog" onClick={() => showPanel('settings')}>
              <Settings size={19} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="icon-button members-toggle" aria-label="Open members" aria-haspopup="dialog" onClick={() => showPanel('members')}>
            <Users size={21} aria-hidden="true" />
          </button>
        </header>
        {chat.connection === 'disconnected' && (
          <div className="connection-error">
            <InlineError message="The connection to Relay closed." actionLabel="Reconnect" action={() => chat.controls.current?.reconnect()} />
          </div>
        )}
        {room ? (
          <Conversation
            key={room.id}
            room={room}
            chat={chat}
            token={session.token}
            user={session.user}
            readEnabled={readEnabled}
            draft={drafts[room.id] || ''}
            changeDraft={(value) => setDrafts((current) => ({ ...current, [room.id]: value }))}
          />
        ) : (
          <div className="room-unselected">
            {chat.roomsError ? (
              <InlineError message={chat.roomsError} action={() => chat.controls.current?.refreshRooms()} />
            ) : chat.roomsLoading ? (
              <p role="status">Loading rooms…</p>
            ) : (
              <p>Select or create a room to start chatting.</p>
            )}
          </div>
        )}
      </main>
      <div className="desktop-members"><MemberRoster {...roster} /></div>
      {panel === 'create' && !session.user.isGuest && (
        <CreateRoomPanel
          directory={directory}
          create={(details) => chat.controls.current.createRoom(details)}
          userId={session.user.id}
          close={close}
        />
      )}
      {panel === 'direct' && !session.user.isGuest && (
        <DirectPicker
          directory={directory}
          create={(userId) => chat.controls.current.createDirect(userId)}
          userId={session.user.id}
          close={close}
        />
      )}
      {panel === 'upgrade' && session.user.isGuest && (
        <UpgradePanel user={session.user} upgrade={upgrade} close={close} />
      )}
      {panel === 'settings' && publicRoom && (
        <RoomSettings
          key={room.id}
          room={room}
          userId={session.user.id}
          directory={directory}
          update={(roomId, details) => chat.controls.current.updateRoom(roomId, details)}
          setAdmin={(roomId, userId, admin) => chat.controls.current.setRoomAdmin(roomId, userId, admin)}
          setMember={(roomId, userId, member) => chat.controls.current.setRoomMember(roomId, userId, member)}
          close={close}
        />
      )}
      {panel === 'rooms' && (
        <Drawer title="Rooms" close={close} side="left" desktopQuery="(min-width: 761px)">
          <RoomSidebar {...sidebar} close={close} />
        </Drawer>
      )}
      {panel === 'members' && (
        <Drawer title="Member roster" close={close} side="right" desktopQuery="(min-width: 1061px)">
          <MemberRoster {...roster} close={close} />
        </Drawer>
      )}
    </div>
  )
}

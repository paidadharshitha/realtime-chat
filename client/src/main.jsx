import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { clearSession, isUnauthorized, readRoom, readToken, request, saveSessionIfCurrent, tokenKey } from './api.js'
import { Entry } from './ui.jsx'
import { Workspace } from './workspace.jsx'
import './styles.css'

function App() {
  const [storedToken, setStoredToken] = useState(readToken)
  const currentToken = useRef(storedToken)
  const pendingUpgrade = useRef(null)
  const [session, setSession] = useState(null)
  const [entryState, setEntryState] = useState(storedToken ? 'checking' : 'entry')
  const [notice, setNotice] = useState('')
  const [restoreAttempt, setRestoreAttempt] = useState(0)

  const showSession = useCallback((token, nextSession = null, message = '') => {
    currentToken.current = token
    setStoredToken(token)
    setSession(nextSession)
    setEntryState(token ? 'checking' : 'entry')
    setNotice(message)
  }, [])

  const endSession = useCallback((token, message = '') => {
    clearSession(token)
    if (currentToken.current !== token) return
    showSession(readToken(), null, message)
  }, [showSession])

  const expire = useCallback((token) => {
    if (pendingUpgrade.current?.token === token) {
      pendingUpgrade.current.expired = true
      return
    }
    endSession(token, 'Your session has ended. Sign in or join as a guest to continue.')
  }, [endSession])

  useEffect(() => {
    function syncSession(event) {
      if (event.key !== tokenKey && event.key !== null) return
      const token = readToken()
      const upgrading = pendingUpgrade.current
      if (token === null && upgrading && upgrading.token === currentToken.current) {
        upgrading.expired = true
        return
      }
      if (token !== currentToken.current) showSession(token)
    }
    window.addEventListener('storage', syncSession)
    return () => window.removeEventListener('storage', syncSession)
  }, [showSession])

  const restoredToken = session?.token
  useEffect(() => {
    if (!storedToken || restoredToken === storedToken) return
    const controller = new AbortController()
    const isCurrent = () => !controller.signal.aborted && currentToken.current === storedToken
    request('/me', { token: storedToken, signal: controller.signal }).then(({ user }) => {
      if (isCurrent()) setSession({ token: storedToken, user })
    }).catch((error) => {
      if (!isCurrent()) return
      if (isUnauthorized(error)) expire(storedToken)
      else {
        setEntryState('restore-error')
        setNotice(error.message)
      }
    })
    return () => controller.abort()
  }, [storedToken, restoredToken, restoreAttempt, expire])

  async function authenticate(mode, body, guestToken) {
    const expectedToken = currentToken.current
    const persistedToken = readToken()
    const room = guestToken ? readRoom(guestToken) : null
    const upgrade = guestToken ? { token: guestToken, expired: false } : null
    if (upgrade) pendingUpgrade.current = upgrade

    const path = { guest: '/sessions', signup: '/auth/register', login: '/auth/login' }[mode]
    try {
      const created = await request(path, { body, token: guestToken })
      // Apply only if this operation still owns the session it started from.
      if (currentToken.current !== expectedToken) return
      if (saveSessionIfCurrent(created.token, persistedToken, { upgrade: Boolean(upgrade), room })) {
        showSession(created.token, created)
      }
    } catch (error) {
      if (upgrade && (upgrade.expired || isUnauthorized(error))) {
        endSession(guestToken, 'Your guest session has ended. Sign in or join again to continue.')
      }
      throw error
    } finally {
      if (pendingUpgrade.current === upgrade) pendingUpgrade.current = null
    }
  }

  async function logout(token) {
    try {
      await request('/auth/logout', { token, method: 'POST' })
    } catch (error) {
      if (!isUnauthorized(error)) throw error
    }
    endSession(token)
  }

  if (session) {
    return (
      <Workspace
        key={session.user.id}
        session={session}
        leave={() => logout(session.token)}
        expire={expire}
        upgrade={(details) => authenticate('signup', details, session.token)}
      />
    )
  }
  return (
    <Entry
      state={entryState}
      notice={notice}
      authenticate={authenticate}
      retry={() => { setEntryState('checking'); setRestoreAttempt((value) => value + 1) }}
      startOver={() => endSession(storedToken)}
    />
  )
}

createRoot(document.getElementById('root')).render(<App />)

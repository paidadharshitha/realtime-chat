import assert from 'node:assert/strict'
import test from 'node:test'

import * as features from '../src/message-features.js'

test('read position uses the latest visible canonical row after clipping to the browser viewport', () => {
  const rows = [
    { id: 'a', top: 90, bottom: 115 },
    { id: 'b', top: 140, bottom: 175 },
    { id: null, top: 180, bottom: 220 },
    { id: 'c', top: 235, bottom: 255 },
  ]
  assert.equal(features.lastVisibleMessageId(rows, { top: 110, bottom: 245 }, 225, true), 'b')
})

test('read position clears when the page loses focus or all canonical rows are clipped', () => {
  const rows = [{ id: 'a', top: 0, bottom: 30 }]
  assert.equal(features.lastVisibleMessageId(rows, { top: 30, bottom: 200 }, 200, true), null)
  assert.equal(features.lastVisibleMessageId(rows, { top: 0, bottom: 200 }, 200, false), null)
})

test('poll submission trims the question and option text', () => {
  assert.deepEqual(features.preparePoll(' Lunch? ', [' Curry ', ' Salads ']), {
    question: 'Lunch?',
    options: ['Curry', 'Salads'],
  })
})

test('poll submission rejects blank, duplicate, and out-of-bounds input', () => {
  assert.equal(features.preparePoll('Lunch?', ['Curry', '  ']), null)
  assert.equal(features.preparePoll('Lunch?', ['Curry', ' Curry ']), null)
  assert.equal(features.preparePoll('Lunch?', ['Curry', 'x'.repeat(81)]), null)
  assert.equal(features.preparePoll('x'.repeat(201), ['Curry', 'Salads']), null)
  assert.equal(features.preparePoll('Lunch?', ['Curry']), null)
  assert.equal(features.preparePoll('Lunch?', ['a', 'b', 'c', 'd', 'e', 'f', 'g']), null)
})

test('replies snapshot the author and distinguish voice notes from empty text', () => {
  assert.deepEqual(features.replySnapshot({
    id: 'a', sender: { id: 'b', displayName: 'Maya', username: 'maya', isGuest: false }, type: 'voice', text: '',
  }), { id: 'a', sender: { id: 'b', displayName: 'Maya' }, type: 'voice', text: '' })
  assert.equal(features.messagePreview({ type: 'voice', text: '' }), 'Voice note')
})

test('a delayed panel response cannot restore a deleted message or quote', async () => {
  const original = {
    id: 'deleted', roomId: 'another-room', text: 'A removed message',
    sender: { id: 'owner', displayName: 'Maya' }, pinned: true,
  }
  const reply = {
    id: 'reply', roomId: 'another-room', text: 'My reply still belongs here',
    replyTo: { id: original.id, sender: original.sender, text: original.text },
  }
  const staleResponse = Promise.withResolvers()
  const deletions = new Map()
  deletions.set(original.id, { messageId: original.id, roomId: original.roomId })
  staleResponse.resolve([original, reply])

  assert.deepEqual(features.visibleMessages(await staleResponse.promise, deletions), [
    { id: 'reply', roomId: 'another-room', text: 'My reply still belongs here', replyTo: null },
  ])
})

test('a deletion clears a matching composer reply without touching other reply drafts', () => {
  const removedDraft = { id: 'deleted', text: 'A removed message' }
  const otherDraft = { id: 'still-here', text: 'An unrelated message' }
  const deletions = new Map([[removedDraft.id, { messageId: removedDraft.id }]])

  assert.equal(features.visibleReply(removedDraft, deletions), null)
  assert.equal(features.visibleReply(otherDraft, deletions), otherDraft)
  assert.equal(features.visibleReply(null, deletions), null)
})

test('only the sender can delete their own persisted text, poll, and voice messages', () => {
  for (const type of ['text', 'poll', 'voice']) {
    const message = { id: 'persisted', type, sender: { id: 'sender', isGuest: type === 'text' } }
    assert.equal(features.canDeleteMessage(message, 'sender'), true)
    assert.equal(features.canDeleteMessage(message, 'reader'), false)
    assert.equal(features.canDeleteMessage({ ...message, status: 'sending' }, 'sender'), false)
    assert.equal(features.canDeleteMessage({ ...message, status: 'failed' }, 'sender'), false)
  }
})

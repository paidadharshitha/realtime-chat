export function lastVisibleMessageId(rows, viewport, windowHeight, foreground) {
  if (!foreground) return null
  const top = Math.max(0, viewport.top)
  const bottom = Math.min(windowHeight, viewport.bottom)
  if (top >= bottom) return null

  for (let index = rows.length - 1; index >= 0; index--) {
    const { id, top: rowTop, bottom: rowBottom } = rows[index]
    if (id && Math.min(rowBottom, bottom) > Math.max(rowTop, top)) return id
  }
  return null
}

export function preparePoll(question, options) {
  const title = question.trim()
  const choices = options.map((option) => option.trim())
  if (!title || title.length > 200 || choices.length < 2 || choices.length > 6
    || choices.some((option) => !option || option.length > 80)
    || new Set(choices).size !== choices.length) return null
  return { question: title, options: choices }
}

export function replySnapshot({ id, sender, text, type = 'text' }) {
  return { id, sender: { id: sender.id, displayName: sender.displayName }, text, type }
}

export function visibleReply(reply, deletions) {
  return reply && deletions?.has(reply.id) ? null : reply
}

export function visibleMessages(messages, deletions) {
  if (!deletions?.size) return messages

  return messages.flatMap((message) => {
    if (deletions.has(message.id)) return []
    const replyTo = visibleReply(message.replyTo, deletions)
    return replyTo === message.replyTo ? [message] : [{ ...message, replyTo }]
  })
}

export function canDeleteMessage(message, userId) {
  return Boolean(userId && !message.status && message.sender.id === userId)
}

export function messagePreview(message) {
  return message.type === 'voice' ? 'Voice note' : message.text || message.poll?.question || ''
}

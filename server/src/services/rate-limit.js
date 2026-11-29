import { ChatError } from './errors.js'

export function createRateLimit(limit, windowMs = 60_000) {
  let resetAt = 0
  const counts = new Map()

  return key => {
    const now = Date.now()
    if (now >= resetAt) {
      counts.clear()
      resetAt = now + windowMs
    }
    const count = counts.get(key) ?? 0
    if (count >= limit) {
      throw new ChatError('RATE_LIMITED', 'Too many requests. Please try again shortly.', 429)
    }
    counts.set(key, count + 1)
  }
}

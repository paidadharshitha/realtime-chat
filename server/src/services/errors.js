export class ChatError extends Error {
  constructor(code, message, status) {
    super(message)
    this.code = code
    this.status = status
  }
}

export function invalidInput(message) {
  return new ChatError('INVALID_INPUT', message, 400)
}

export function unauthorized() {
  return new ChatError('UNAUTHORIZED', 'A valid session is required.', 401)
}

export function forbidden(message = 'You do not have access to this conversation.') {
  return new ChatError('FORBIDDEN', message, 403)
}

export function reportFailure(error, logger) {
  // Driver error details can contain user data from a rejected document.
  logger.error('Relay operation failed.', { name: error?.name, code: error?.code })
}

export function describeError(error, logger) {
  if (error instanceof ChatError) {
    const details = { code: error.code, message: error.message }
    if (error.deletion) details.deletion = error.deletion
    return { status: error.status, error: details }
  }
  reportFailure(error, logger)
  return {
    status: 500,
    error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
  }
}

/** The message of a thrown value, if it has a non-empty one. */
export function messageOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'message' in error && error.message) return String(error.message);
  return undefined;
}

/** The message of anything thrown: an Error's message, or the value itself as a string. */
export function errorMessage(error: unknown): string {
  return messageOf(error) ?? String(error);
}

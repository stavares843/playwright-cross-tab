/** The message of anything thrown: an Error's message, or the value itself as a string. */
export function errorMessage(error: unknown): string {
  if (error instanceof Object && 'message' in error && error.message) return String(error.message);
  return String(error);
}

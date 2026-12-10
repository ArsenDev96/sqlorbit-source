/**
 * Safe internal logging (F-4).
 *
 * Exceptions SQLOrbit catches can carry data in their text: a custom classifier may interpolate a driver-supplied code,
 * a parameter Proxy's trap any value, an operator callback a credential. Log lines therefore never contain an
 * exception's message, name, stack or any other own text: only a fixed word for the built-in class it belongs to.
 */
export type ErrorKind = 'TypeError' | 'RangeError' | 'SyntaxError' | 'ReferenceError' | 'Error' | 'non-Error value' | 'unreadable value';

/** A fixed description of a thrown value: its built-in error class at most. Never throws. */
export function errorKind(err: unknown): ErrorKind {
  try {
    if (err instanceof TypeError) return 'TypeError';
    if (err instanceof RangeError) return 'RangeError';
    if (err instanceof SyntaxError) return 'SyntaxError';
    if (err instanceof ReferenceError) return 'ReferenceError';
    if (err instanceof Error) return 'Error';
    return 'non-Error value';
  } catch {
    // A Proxy whose getPrototypeOf trap throws.
    return 'unreadable value';
  }
}

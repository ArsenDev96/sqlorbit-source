import { types } from 'node:util';

/**
 * Safe internal logging (F-4).
 *
 * Exceptions SQLOrbit catches can carry data in their text: a custom classifier may interpolate a driver-supplied code,
 * a parameter Proxy's trap any value, an operator callback a credential. Log lines therefore never contain an
 * exception's message, name, stack or any other own text: only a fixed word for the built-in class it belongs to.
 */
export type ErrorKind = 'TypeError' | 'RangeError' | 'SyntaxError' | 'ReferenceError' | 'Error' | 'non-Error value' | 'unreadable value';

const BUILT_IN: ReadonlyArray<readonly [object, ErrorKind]> = [
  [TypeError.prototype, 'TypeError'],
  [RangeError.prototype, 'RangeError'],
  [SyntaxError.prototype, 'SyntaxError'],
  [ReferenceError.prototype, 'ReferenceError'],
  [Error.prototype, 'Error'],
];
/** Far beyond any class hierarchy: a longer prototype chain is not followed. */
const MAX_PROTOTYPES = 100;

/**
 * A fixed description of a thrown value: its built-in error class at most. Never throws, and runs no code of the value: it reads prototypes only,
 * and stops at a Proxy, whose `getPrototypeOf` trap `instanceof` would call.
 */
export function errorKind(err: unknown): ErrorKind {
  if ((typeof err !== 'object' && typeof err !== 'function') || err === null) return 'non-Error value';
  let value: object = err;
  for (let i = 0; i < MAX_PROTOTYPES; i++) {
    if (types.isProxy(value)) return 'unreadable value';
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype === null) return 'non-Error value';
    for (const [builtIn, kind] of BUILT_IN) if (prototype === builtIn) return kind;
    value = prototype;
  }
  return 'unreadable value';
}

import { createHmac, randomBytes, type Hmac } from 'node:crypto';

/**
 * Parameter handling.
 *
 * Parameter values are never stored. To tell "the same query run for 20
 * different parent ids" (possible N+1) apart from "the identical query run 20
 * times" (possible redundant query), the collector keeps a short keyed hash of
 * each parameter set. The key is random per process and stays in memory.
 * In-process consumers can read digests on recorded events. Dashboard HTTP
 * responses omit them.
 *
 * The work per parameter set is bounded (A-2), and the digest says whether every value was read in full (DI-3). A digest that is not complete
 * can still tell two parameter sets apart (different digests mean different values), but two equal ones only mean "the same as far as read",
 * so no finding may call them identical.
 */
const KEY = randomBytes(32);
/** Nesting read inside the parameter list. A value nested deeper is not read, and the digest is not complete. */
const MAX_DEPTH = 4;
/** Items read of one array, and keys of the parameter object itself. */
const MAX_ITEMS = 256;
/** Strings and binary values longer than twice this are read as length + first and last part. */
const SAMPLE = 8192;
/** Values visited per parameter set, whatever its shape: 256 items nested 4 deep would otherwise be 256⁴. */
const MAX_NODES = 4096;
/** Characters and bytes of the values read per parameter set, in all. */
const MAX_UNITS = 256 * 1024;

/** The keys of a named-parameter object, listed once; undefined for anything else. Listing is linear in the object's size, as for any reader. */
export function namedParameterKeys(parameters: unknown): string[] | undefined {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return undefined;
  const proto = Object.getPrototypeOf(parameters) as unknown;
  return proto === Object.prototype || proto === null ? Object.keys(parameters) : undefined;
}

/** More named parameters than this and the digest is not complete; the paging clause is then not isolated either, so they are listed only once. */
export const MAX_NAMED_PARAMETERS = 256;

export function countParameters(parameters: unknown): number {
  if (Array.isArray(parameters)) return parameters.length;
  if (parameters && typeof parameters === 'object') return Object.keys(parameters).length;
  return 0;
}

/** A keyed digest of one execution's literal-preserving text and parameters. */
export interface ParameterDigest {
  hash: string;
  /** False when some value was not read in full: a bound below was reached, or the value's content cannot be read (a Map, a class instance). */
  complete: boolean;
}

class Feeder {
  private nodes = 0;
  private units = 0;
  complete = true;

  constructor(
    private readonly h: Hmac,
    /** The parameter object's keys, when the caller has listed them already. */
    private readonly ownKeys?: string[],
  ) {}

  private text(tag: string, length: number, whole: () => string | Uint8Array, head: () => string | Uint8Array, tail: () => string | Uint8Array): void {
    this.h.update(`${tag}${length}:`);
    if (length <= 2 * SAMPLE && this.units + length <= MAX_UNITS) {
      this.units += length;
      this.h.update(whole());
      return;
    }
    this.complete = false;
    if (this.units + 2 * SAMPLE > MAX_UNITS) return;
    this.units += 2 * SAMPLE;
    this.h.update(head()).update(tail());
  }

  /**
   * One value at `depth` inside the parameter list (the list itself is depth 0). Plain objects are read only as the parameter list itself
   * (named parameters): listing the keys of an object costs time linear in its size before the first key can be read, so a value that is an
   * object (a JSON document, say) is digested by its kind only, and the digest is not complete.
   */
  feed(value: unknown, depth: number): void {
    if (++this.nodes > MAX_NODES) {
      this.complete = false;
      return;
    }
    if (value === null) return void this.h.update('n;');
    switch (typeof value) {
      case 'undefined':
        this.h.update('u;');
        return;
      case 'string':
        this.text('s', value.length, () => value, () => value.slice(0, SAMPLE), () => value.slice(-SAMPLE));
        return;
      case 'number':
      case 'bigint':
      case 'boolean':
        this.h.update(`${(typeof value)[0]}${String(value)};`);
        return;
      case 'object':
        break;
      default:
        // A function or symbol is not a value a driver sends; its content is not read.
        this.complete = false;
        this.h.update('?;');
        return;
    }
    if (depth >= MAX_DEPTH) {
      this.complete = false;
      return void this.h.update('…;');
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      this.text('b', bytes.byteLength, () => bytes, () => bytes.subarray(0, SAMPLE), () => bytes.subarray(bytes.byteLength - SAMPLE));
      return;
    }
    if (value instanceof Date) {
      this.h.update(`d${value.getTime()};`);
      return;
    }
    if (Array.isArray(value)) {
      this.h.update(`a${value.length}[`);
      const n = Math.min(value.length, MAX_ITEMS);
      if (value.length > n) this.complete = false;
      for (let i = 0; i < n && this.nodes <= MAX_NODES; i++) this.feed(value[i], depth + 1);
      this.h.update(']');
      return;
    }
    const proto = Object.getPrototypeOf(value) as unknown;
    if (depth === 0 && (proto === Object.prototype || proto === null)) {
      // The named-parameter object. Its keys are listed once, as countParameters does.
      const all = this.ownKeys ?? Object.keys(value as object);
      const keys = all.length > MAX_NAMED_PARAMETERS ? all.slice(0, MAX_NAMED_PARAMETERS) : [...all];
      if (keys.length < all.length) this.complete = false;
      keys.sort();
      this.h.update(`o${all.length}{`);
      for (const k of keys) {
        if (this.nodes > MAX_NODES) break;
        this.h.update(`${k}=`);
        this.feed((value as Record<string, unknown>)[k], depth + 1);
      }
      this.h.update('}');
      return;
    }
    // A nested object, a Map, a Set or a class instance: its kind only. Its content is not read.
    this.complete = false;
    this.h.update(value instanceof Map ? 'M?;' : value instanceof Set ? 'S?;' : proto === Object.prototype || proto === null ? 'o?;' : 'c?;');
  }
}

/**
 * Digest of one execution: its literal-preserving text, read in full (it is bounded by maxInputLength, and the normalizer has already read it),
 * and its parameters, read within the bounds above. Undefined when the parameters cannot be read at all (a throwing getter or proxy).
 */
export function digestExecution(text: string, parameters: unknown, ownKeys?: string[]): ParameterDigest | undefined {
  const h = createHmac('sha256', KEY);
  const f = new Feeder(h, ownKeys);
  try {
    h.update(`t${text.length}:`).update(text);
    if (parameters !== undefined && parameters !== null) f.feed(parameters, 0);
  } catch {
    return undefined; // exotic getters/proxies: skip rather than break the app
  }
  return { hash: h.digest('hex').slice(0, 16), complete: f.complete };
}

/** Returns a 16-hex-character keyed hash of the parameter values, or undefined for none. Bounded like {@link digestExecution}. */
export function hashParameters(parameters: unknown): string | undefined {
  if (parameters === undefined || parameters === null) return undefined;
  if (Array.isArray(parameters) && parameters.length === 0) return undefined;
  const h = createHmac('sha256', KEY);
  try {
    new Feeder(h).feed(parameters, 0);
  } catch {
    return undefined;
  }
  return h.digest('hex').slice(0, 16);
}

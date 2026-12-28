import { createHmac, randomBytes, type Hmac } from 'node:crypto';
import { types } from 'node:util';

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
 * Five rules hold for all of it (A-2, DI-3):
 *  1. The parameters of an execution are classified once, by {@link parameterSet}, and each nested value where it stands, by {@link kindOf}. What is not
 *     one of the four supported kinds is not looked into: no name of it is listed and no value taken.
 *  2. A value leaves its list or object only through `Reader.take`, which reads an own data property, each at most once per execution. So no trap of a
 *     proxy runs, no getter, and nothing on a prototype. The same holds for the records of this file: a field is read only where it is an own field.
 *  3. `Reader.take` and `Reader.pay` are the only places that count, from one budget per execution, before the work is done. Text is paid for in each
 *     pass that this file makes over it: a whole string is passed to the hash as it is (one), a number is written out and then hashed (two), and so are the
 *     parts cut out of a long string. A value that is reached twice is paid for twice.
 *  4. When the budget does not allow the next step, or a value cannot be taken, reading stops there, and what was read so far decides nothing.
 *  5. An execution whose parameters were not read in full has no part in deciding a finding (`complete`, analysis/analyzer.ts).
 *
 * Outside the budget: listing the names of a plain object, once (accepted, A-2), and what the JavaScript engine does within one operation.
 *
 * All text is hashed as UTF-16, which keeps every JavaScript string apart from every other. UTF-8 does not: it has one replacement for all halves of
 * surrogate pairs that stand alone.
 *
 * Not proven: that an object of named parameters is an ordinary one. See {@link kindOf}.
 */
const KEY = randomBytes(32);
/** Every text goes into the hash in this encoding, marks included. */
const TEXT = 'utf16le';
/** Nesting read inside the parameter list. A value nested deeper is not read, and the digest is not complete. */
const MAX_DEPTH = 4;
/** Items read of one array. */
const MAX_ITEMS = 256;
/** Strings and binary values longer than twice this are read as length + first and last part. */
const SAMPLE = 8192;
/** Values fetched per execution, whatever their shape, the list itself included: 256 items nested 4 deep would otherwise be 256⁴. */
const MAX_VALUES = 4096;
/** Characters (of strings, names, numbers and dates) and bytes read per execution, in all. */
const MAX_UNITS = 256 * 1024;
/** More named parameters than this and none is read. */
const MAX_NAMED_PARAMETERS = 256;
/** No number, date or BigInt of 64 bits is longer than this as text. */
const LONGEST_NUMBER = 32;
/** A BigInt of up to this many hexadecimal digits is read in full; one beyond it is told apart by its sign and last 8 KB only. */
const LONGEST_BIG = 2 * SAMPLE;
const BIG_LIMIT = 1n << BigInt(4 * LONGEST_BIG);

/**
 * The objects of the language that have content of their own and are neither a list, binary data nor a date. Node.js recognizes each by what it is, not
 * by its prototype, which the application can replace. These are all that `node:util` can recognize without looking at a property.
 */
const OTHER_BUILT_IN: readonly ((value: unknown) => boolean)[] = [
  // Listing their names is not harmless: a module namespace reads its exports, a String object has a name for each character.
  types.isModuleNamespaceObject,
  types.isBoxedPrimitive,
  types.isArgumentsObject,
  // Their content is not in their properties: by those alone, two that differ would look the same, and read in full.
  types.isMap,
  types.isSet,
  types.isWeakMap,
  types.isWeakSet,
  types.isMapIterator,
  types.isSetIterator,
  types.isGeneratorObject,
  types.isPromise,
  types.isRegExp,
  types.isNativeError,
  types.isAnyArrayBuffer,
  types.isExternal,
];

/**
 * What an object is, decided without running code of the application and without looking at its properties. A proxy is asked for first: every later
 * step could reach a trap of it. A list, binary data and a date are recognized by what they are.
 *
 * `plain` is weaker. It says: the prototype is that of a plain object or none, and the object is none of {@link OTHER_BUILT_IN}. That is no proof of an
 * ordinary object:
 *  - An object that Node.js or a native add-on made can answer for its properties with native code. Such an object usually has a prototype of its own and is
 *    refused. We know no safe way to tell it apart if its prototype is one of these two (shown for the global object of a `vm` context and an object of
 *    better-sqlite3, both after their prototype was replaced; LIMITATIONS.md).
 *  - An object that lost its prototype and is of no kind above, such as an instance of a class or a WeakRef, looks like any other. What is read of it is what it has as
 *    own data properties, like of any object of named parameters. That runs no code.
 */
function kindOf(value: object): 'list' | 'bytes' | 'date' | 'plain' | 'unsupported' {
  if (types.isProxy(value)) return 'unsupported';
  if (Array.isArray(value)) return 'list';
  if (ArrayBuffer.isView(value)) return 'bytes';
  if (types.isDate(value)) return 'date';
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return 'unsupported';
  return OTHER_BUILT_IN.some((is) => is(value)) ? 'unsupported' : 'plain';
}

/** The built-in getters of binary data, taken once and applied to the object: no own property, subclass or prototype can stand in for them. */
const getterOf = (proto: object, name: string) => Object.getOwnPropertyDescriptor(proto, name)?.get as () => unknown;
const rangeOf = (proto: object) => ({ buffer: getterOf(proto, 'buffer'), byteOffset: getterOf(proto, 'byteOffset'), byteLength: getterOf(proto, 'byteLength') });
const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype) as object;
const TYPED_ARRAY_LENGTH = getterOf(TYPED_ARRAY, 'length');
const TYPED_ARRAY_RANGE = rangeOf(TYPED_ARRAY);
const DATA_VIEW_RANGE = rangeOf(DataView.prototype);

const Bytes = Uint8Array;

/**
 * The size of a typed array or DataView, and its bytes from `from` up to `to`, not copied. Each part is a new view of the buffer with explicit bounds: `subarray`
 * and `slice` would ask the constructor for its `Symbol.species`, which the application can define.
 */
function bytesOf(view: object): { size: number; part: (from: number, to: number) => Uint8Array } {
  const range = types.isDataView(view) ? DATA_VIEW_RANGE : TYPED_ARRAY_RANGE;
  const buffer = Reflect.apply(range.buffer, view, []) as ArrayBuffer;
  const start = Reflect.apply(range.byteOffset, view, []) as number;
  return { size: Reflect.apply(range.byteLength, view, []) as number, part: (from, to) => new Bytes(buffer, start + from, to - from) };
}

/** A list or plain object, as {@link kindOf} found it. No index signature, on purpose: `from[key]` would search the prototypes and run getters. */
type Source = object;

/** The parameters of one execution, classified. No value has been taken yet. Read only the fields of its kind: any other could come from a prototype. */
export type ParameterSet =
  | { readonly kind: 'list'; readonly count: number; readonly from: Source }
  /** `names` is undefined when there are too many, or they are too long together: then none of the values is read. */
  | { readonly kind: 'named'; readonly count: number; readonly from: Source; readonly names: readonly string[] | undefined; readonly nameUnits: number }
  /** One value in place of a list: mysql2 accepts that. */
  | { readonly kind: 'value'; readonly count: number; readonly value: unknown }
  /** `unsupported`: a proxy, a Map, a class instance, a module namespace and the like. It counts as no parameters. */
  | { readonly kind: 'none' | 'unsupported'; readonly count: 0 };

const NO_PARAMETERS: ParameterSet = { kind: 'none', count: 0 };
const UNSUPPORTED: ParameterSet = { kind: 'unsupported', count: 0 };

/** The count is stored with the event and shown. So it is a whole number, or 0. */
const countOf = (n: unknown): number => (typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0);

/**
 * Classifies and counts the parameters of one execution. The only place that lists names, and only those of a plain object: once, in time linear in
 * their number (accepted, A-2: no language feature lists only some of an object's keys). Never throws.
 */
export function parameterSet(parameters: unknown): ParameterSet {
  if (parameters === undefined || parameters === null) return NO_PARAMETERS;
  if (typeof parameters !== 'object') return { kind: 'value', count: 0, value: parameters };
  try {
    switch (kindOf(parameters)) {
      case 'list':
        return { kind: 'list', count: countOf((parameters as unknown[]).length), from: parameters };
      case 'bytes':
        // Binary data in place of a list: as many as it has elements. A DataView has none, and no length to ask for.
        return { kind: 'value', count: types.isDataView(parameters) ? 0 : countOf(Reflect.apply(TYPED_ARRAY_LENGTH, parameters, [])), value: parameters };
      case 'date':
        return { kind: 'value', count: 0, value: parameters };
      case 'plain': {
        const names = Object.keys(parameters);
        let nameUnits = 0;
        if (names.length <= MAX_NAMED_PARAMETERS) for (const name of names) nameUnits += name.length;
        const fit = names.length <= MAX_NAMED_PARAMETERS && nameUnits <= MAX_UNITS;
        return { kind: 'named', count: countOf(names.length), from: parameters, names: fit ? names : undefined, nameUnits };
      }
      default:
        return UNSUPPORTED;
    }
  } catch {
    return UNSUPPORTED;
  }
}

/**
 * The parameters of one input of `record()`. The field is taken only if it is an own data property. If it is a getter, or could come from a proxy or a
 * prototype, the parameters are not known: they count as none, and the execution as not read in full. Never throws.
 */
export function parametersOf(input: object): ParameterSet {
  try {
    if (types.isProxy(input)) return UNSUPPORTED;
    const own = Object.getOwnPropertyDescriptor(input, 'parameters');
    if (own !== undefined) return Object.hasOwn(own, 'value') ? parameterSet(own.value) : UNSUPPORTED;
    const proto = Object.getPrototypeOf(input) as unknown;
    return proto === null || (proto === Object.prototype && !Object.hasOwn(Object.prototype, 'parameters')) ? NO_PARAMETERS : UNSUPPORTED;
  } catch {
    return UNSUPPORTED;
  }
}

/** How many parameters there are: the length of a list, or the number of names of a plain object. Any other container counts as none. */
export function countParameters(parameters: unknown): number {
  return parameterSet(parameters).count;
}

/** A keyed digest of one execution's literal-preserving text and parameters. */
export interface ParameterDigest {
  /** Undefined when a value that the paging clause binds could not be read, or no longer fit the budget. */
  hash: string | undefined;
  /** False when some value was not read in full: it was over a bound of its own, or its content is not read (a Map, a nested object). */
  complete: boolean;
  /** The same without the paging clause and its values, when a paging clause was given and everything outside it was read in full. */
  rowHash: string | undefined;
}

/**
 * A statement's trailing paging clause: the text without it, and which entries of the parameter list or object it alone binds: indexes, or every name it
 * may bind. An entry that the rest of the statement binds as well is not among them: it selects rows too.
 */
export interface PagingClause {
  sql: string;
  held: ReadonlySet<number | string>;
  /** The numbers written in a clause without placeholders. It then binds the `held` entries, in this order, only if they equal these. */
  literals: readonly string[] | undefined;
}

type Key = number | string;
const NONE: ReadonlySet<Key> = new Set();

/** Is this parameter the number written as `literal`, digit for digit? A BigInt is compared as a number and never written out, so `literal` must have no leading 0. */
export function isLiteral(value: unknown, literal: string): boolean {
  if (typeof value === 'bigint') return (literal.length === 1 || !literal.startsWith('0')) && value === BigInt(literal);
  return (typeof value === 'number' || typeof value === 'string') && String(value) === literal;
}

/** Text of our own or of a parameter, into the hash. */
const mark = (h: Hmac, text: string): void => void h.update(text, TEXT);

/** The last {@link SAMPLE} hexadecimal digits of a BigInt without its sign. `asUintN` alone gives those of a negative one's two's complement. */
function lowDigits(value: bigint): bigint {
  const low = BigInt.asUintN(4 * SAMPLE, value);
  return value < 0n ? BigInt.asUintN(4 * SAMPLE, -low) : low;
}

/** Thrown when the budget does not allow the next step, or a value cannot be taken. Never leaves this file. */
const STOP = new Error('parameters not read to the end');

/** Reads the parameters of one execution, all of them within one budget. */
class Reader {
  /** The list or object of parameters itself is the first value. */
  private values = MAX_VALUES - 1;
  private units = MAX_UNITS;
  /** What was taken, by the list or object itself. At most one entry for each value of the budget, and gone with the reader. */
  private readonly taken = new Map<Source, Map<Key, unknown>>();
  complete = true;

  /**
   * Takes one value from the application's list or object. Nothing else does. Only an own data property is a value. A place that is empty (a sparse
   * list) is not: what the driver finds there is up to the prototypes. A getter is not run: it could do anything, and give another value each time.
   * A list that is reached again, through another reference or a cycle, is not read again. Every visit counts all the same.
   */
  take(from: Source, key: Key): unknown {
    if (this.values <= 0 || this.units <= 0) throw STOP;
    this.values--;
    let slots = this.taken.get(from);
    if (slots === undefined) this.taken.set(from, (slots = new Map()));
    else if (slots.has(key)) return slots.get(key);
    const own = Object.getOwnPropertyDescriptor(from, key);
    if (own === undefined || !Object.hasOwn(own, 'value')) throw STOP;
    slots.set(key, own.value);
    return own.value;
  }

  /** Pays for one pass over `units` characters or bytes (cutting out, converting, hashing or comparing them), before it is done. */
  private pay(units: number): void {
    if (units > this.units) throw STOP;
    this.units -= units;
  }

  /** Writes a value out as text and pays for two passes: writing it, for which `most` is set aside and the rest given back, and hashing it. */
  private written(most: number, write: () => string): string {
    this.pay(most);
    const text = write();
    this.units += most - text.length;
    this.pay(text.length);
    return text;
  }

  /** Everything but the `held` entries, into `h`. Returns the keys of the entries that were held back, in an order that depends on them alone. */
  read(h: Hmac, set: ParameterSet, held: ReadonlySet<Key> = NONE): Key[] {
    switch (set.kind) {
      case 'none':
        return [];
      case 'unsupported':
        this.inPart(h, '?;');
        return [];
      case 'value':
        this.feed(h, set.value, 0);
        return [];
      case 'list':
        this.list(h, set.from, set.count, 0, held);
        // An item past the item bound is not read for the clause either.
        return [...held].filter((key) => typeof key === 'number' && key < MAX_ITEMS);
      case 'named':
        // Names that do not all fit are not read in part. Which ones come first is up to the application: the same values in another order would
        // count as another set. Only their number tells such sets apart.
        if (set.names) return this.named(h, set.from, set.names, set.nameUnits, held);
        this.inPart(h, `o${set.count}?;`);
        return [];
    }
  }

  /** The entries of a plain object, whatever the order the application gave them. Each pass over the text of the names is paid for. */
  private named(h: Hmac, from: Source, names: readonly string[], units: number, held: ReadonlySet<Key>): Key[] {
    this.pay(units); // to be hashed, here or with the clause
    if (held.size > 0) this.pay(units); // to be matched with the clause
    // By length first: only names of one length are compared as text, each time paid for.
    const ordered = [...names].sort((a, b) => {
      if (a.length !== b.length) return a.length - b.length;
      this.pay(a.length);
      return a < b ? -1 : 1;
    });
    const back = ordered.map((name) => held.has(name));
    mark(h, 'o{');
    ordered.forEach((name, i) => {
      if (!back[i]) this.entry(h, name, this.take(from, name));
    });
    return ordered.filter((_, i) => back[i]);
  }

  entry(h: Hmac, name: Key, value: unknown): void {
    mark(h, `${String(name).length}:${name}=`);
    this.feed(h, value, 1);
  }

  /** Are these values the numbers written in the paging clause? Paid for: writing the value out, and one pass over the number: comparing it, or for a BigInt reading it. */
  equal(values: readonly unknown[], literals: readonly string[]): boolean {
    return values.every((value, i) => {
      const literal = literals[i] as string;
      this.pay(LONGEST_NUMBER + literal.length);
      return isLiteral(value, literal);
    });
  }

  /** One taken value at `depth` inside the parameter list (the list itself is depth 0). */
  feed(h: Hmac, value: unknown, depth: number): void {
    if (value === null) return mark(h, '0;');
    switch (typeof value) {
      case 'undefined':
        return mark(h, 'u;');
      case 'boolean':
        return mark(h, value ? 'T;' : 'F;');
      case 'string':
        return this.text(h, value);
      case 'number':
        return this.number(h, 'n', value);
      case 'bigint':
        return this.big(h, value);
      case 'object':
        break;
      default:
        // A function or symbol is not a value a driver sends; its content is not read.
        return this.inPart(h, '?;');
    }
    if (depth >= MAX_DEPTH) return this.inPart(h, '…;');
    switch (kindOf(value)) {
      case 'list':
        return this.list(h, value, (value as unknown[]).length, depth);
      case 'bytes':
        return this.bytes(h, value);
      case 'date':
        return this.number(h, 'd', Date.prototype.getTime.call(value));
      default:
        // A nested plain object (a JSON document, say) as well: listing its keys costs time linear in its size before the first can be read.
        return this.inPart(h, '?;');
    }
  }

  private list(h: Hmac, from: Source, length: number, depth: number, held: ReadonlySet<Key> = NONE): void {
    mark(h, 'a[');
    const n = Math.min(length, MAX_ITEMS);
    for (let i = 0; i < n; i++) if (!held.has(i)) this.feed(h, this.take(from, i), depth + 1);
    if (length > n) this.inPart(h, `…${length}`);
    // The end of the outermost list is the end of what is digested: the values of a paging clause can still be added to it.
    if (depth > 0) mark(h, ']');
  }

  /** Stands for a value that is not read in full. It depends on the value alone, never on what is left of the budget. */
  private inPart(h: Hmac, text: string): void {
    this.complete = false;
    mark(h, text);
  }

  private number(h: Hmac, tag: string, value: number | bigint): void {
    mark(h, `${tag}${this.written(LONGEST_NUMBER, () => String(value))};`);
  }

  /** A BigInt can have millions of digits, and writing them out takes the time: its size is checked first. Its sign is part of the mark, not of the digits. */
  private big(h: Hmac, value: bigint): void {
    if (BigInt.asIntN(64, value) === value) return this.number(h, 'i', value);
    const whole = value < BIG_LIMIT && value > -BIG_LIMIT;
    const digits = this.written(LONGEST_BIG, () => (whole ? (value < 0n ? -value : value) : lowDigits(value)).toString(16));
    const text = `I${value < 0n ? '-' : ''}${whole ? '' : '…'}${digits};`;
    if (whole) mark(h, text);
    else this.inPart(h, text);
  }

  /** A string of up to twice {@link SAMPLE} is hashed as it is. Of a longer one, two parts are cut out and then hashed. */
  private text(h: Hmac, value: string): void {
    const { length } = value;
    const whole = length <= 2 * SAMPLE;
    this.pay(whole ? length : 2 * SAMPLE);
    if (whole) {
      mark(h, `s${length}:`);
      return mark(h, value);
    }
    const [head, tail] = [value.slice(0, SAMPLE), value.slice(length - SAMPLE)];
    this.pay(2 * SAMPLE);
    mark(h, `s${length}:`);
    mark(h, head);
    this.inPart(h, '…');
    mark(h, tail);
  }

  /** The same for binary data. A part of it is a view: making one reads no byte. */
  private bytes(h: Hmac, view: object): void {
    const { size, part } = bytesOf(view);
    const whole = size <= 2 * SAMPLE;
    this.pay(whole ? size : 2 * SAMPLE);
    mark(h, `b${size}:`);
    if (whole) return void h.update(part(0, size));
    h.update(part(0, SAMPLE));
    this.inPart(h, '…');
    h.update(part(size - SAMPLE, size));
  }
}

const digestOf = (tag: string, text: string): Hmac => createHmac('sha256', KEY).update(`${tag}${text.length}:`, TEXT).update(text, TEXT);

/**
 * Digest of one execution: its literal-preserving text, read in full (it is bounded by maxInputLength, and the normalizer has already read it),
 * and its parameters, read within the budget. Undefined when they could not be read to the end: the budget did not allow the next step, or a place
 * in a list or object was empty or a getter. A last step that uses up exactly what is left is still done.
 *
 * With a paging clause, everything outside it is read first, into the row digest, and the clause's own values last, whatever the style of the clause.
 * The digest covers the text, the row digest and the clause's values. So a value of the clause that cannot be read costs the digest, not the row digest.
 */
export function digestExecution(text: string, set: ParameterSet, paging?: PagingClause): ParameterDigest | undefined {
  const reader = new Reader();
  let rowHash: string | undefined;
  try {
    const h = digestOf('t', text);
    if (paging) {
      const row = digestOf('t', paging.sql);
      let keys = reader.read(row, set, paging.held);
      // Only a list or a plain object holds entries back.
      const take = (key: Key) => (set.kind === 'list' || set.kind === 'named' ? reader.take(set.from, key) : undefined);
      let values: unknown[] | undefined;
      if (paging.literals !== undefined && paging.literals.length === keys.length) {
        // A clause without placeholders: if the last parameters are not its numbers, they belong to the row.
        values = keys.map(take);
        if (!reader.equal(values, paging.literals)) {
          for (const value of values) reader.feed(row, value, 1);
          keys = [];
        }
      }
      const all = row.digest('hex');
      if (reader.complete) rowHash = all.slice(0, 16);
      mark(h, `r${all}`);
      keys.forEach((key, i) => reader.entry(h, key, values ? values[i] : take(key)));
    } else reader.read(h, set);
    return { hash: h.digest('hex').slice(0, 16), complete: reader.complete, rowHash };
  } catch {
    // The budget is used up, or a value cannot be taken: do without it rather than break the app or guess.
    return rowHash === undefined ? undefined : { hash: undefined, complete: false, rowHash };
  }
}

/**
 * Returns a 16-hex-character keyed hash of the parameter values, read within the bounds of {@link digestExecution}.
 *
 * Undefined for `undefined`, `null` and an empty list, and when the parameters could not be read to the end: the next step would have gone over the 4,096
 * values or 256 KB (a last step that uses them up exactly is still done), or a place in a list or object is empty or a getter. `{}` has a hash.
 *
 * Otherwise a hash, also of parameters that are read in part by rule. Two such sets can have the same hash and still differ: strings, binary values and
 * BigInts over 16 KB, lists over 256 items, nesting over 4 levels, functions, nested objects and all others that are not looked into, and named
 * parameters of which there are more than 256 or whose names are over 256 KB together (these are told apart by their number only).
 */
export function hashParameters(parameters: unknown): string | undefined {
  const set = parameterSet(parameters);
  if (set.kind === 'none' || (set.kind === 'list' && set.count === 0)) return undefined;
  const h = createHmac('sha256', KEY);
  try {
    new Reader().read(h, set);
  } catch {
    return undefined;
  }
  return h.digest('hex').slice(0, 16);
}

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { SQLOrbitConfigError } from '../options';
import { isLoopbackAddress } from './network';

/** Minimum length of a dashboard access token. */
export const MIN_TOKEN_LENGTH = 24;

const OBVIOUS_TOKENS = /^(change.?me|password|secret|token|admin|sqlorbit|querylens|test|default|example|placeholder|x+|0+)$/i;

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Maximum length of a token; longer presented tokens are rejected without comparing. */
const MAX_TOKEN_LENGTH = 1024;

/** Fewer distinct characters than this is a hand-made value. Random 24-character hex tokens: none of 2·10^6 had fewer than 6 (fewer than 8: about one in 4·10^4). */
const MIN_DISTINCT = 6;

const GENERATE_HINT = `generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`;

/**
 * SHA-256 (hex) of five values used during development, whose history cannot be confirmed (SECURITY.md,
 * "Retired development values"). Refused whatever their strength. The values themselves are in no published file.
 */
const RETIRED_DEVELOPMENT_VALUES: ReadonlySet<string> = new Set([
  '78be7311af20c60339f7ee14adb980434a9c315fe2096b25587a536041260ab3',
  '5e0819ebc7262c5eff7e6323a2f1ba0f3835f5c62bae3ae82df1256139d87fd4',
  '02a7ad544f146296c243f28bdb95d92dd3d5f680168725f414ddff002138c4a9',
  '8966785fba21894dd7b159ecba4d52c26db2318c7afa83732d8ab7c3bcecc52e',
  'ed9ce124d3205a69dcd2d06511f9fd4f6840a137ac7e00e0b68715f94f9fd724',
]);

/**
 * Words that show up in hand-written tokens. Only words of six or more letters: a
 * 32-byte base64url token contains one of these by chance about once in 10^7
 * (five-letter words such as "admin" were hit about once in 4·10^5). "querylens" is the product's former
 * name, still likely in tokens typed before the rename.
 */
const HUMAN_WORDS = ['password', 'passwd', 'secret', 'sqlorbit', 'querylens', 'changeme', 'qwerty', 'letmein', 'welcome', 'example', 'default', 'dashboard'];

/** Keyboard rows and ordered alphabets; walking along them is typical of typed tokens. */
const SEQUENCES = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];

/** True when the token repeats a shorter unit, e.g. "Password1Password1Password1". */
function isPeriodic(token: string): boolean {
  outer: for (let p = 1; p <= token.length / 2; p++) {
    for (let i = p; i < token.length; i++) if (token[i] !== token[i - p]) continue outer;
    return true;
  }
  return false;
}

/**
 * True when at least three quarters of the adjacent character pairs step along a keyboard row or
 * alphabet. Random hex often has neighbouring digits or letters: at one half, one 24-character hex
 * token in about 10^5 was rejected; at three quarters none in 2·10^6 came close.
 */
function isMostlySequential(token: string): boolean {
  const t = token.toLowerCase();
  let steps = 0;
  for (let i = 1; i < t.length; i++) {
    const pair = t.slice(i - 1, i + 1);
    const reversed = `${pair[1]}${pair[0]}`;
    if (SEQUENCES.some((s) => s.includes(pair) || s.includes(reversed))) steps++;
  }
  return steps * 4 >= (t.length - 1) * 3;
}

/**
 * Throws if a configured token is unusable or recognisably human-chosen.
 *
 * These checks cannot measure randomness. They reject short values,
 * placeholders, repetitions, keyboard or alphabet walks and common words; a
 * passphrase or other hand-made value can still pass. Tokens should be
 * generated (32 random bytes, see the error message), never typed.
 */
export function validateToken(token: string): void {
  if (typeof token !== 'string' || token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) {
    throw new SQLOrbitConfigError(`auth.token must be a random string of ${MIN_TOKEN_LENGTH} to ${MAX_TOKEN_LENGTH} characters (${GENERATE_HINT})`);
  }
  const lower = token.toLowerCase();
  if (OBVIOUS_TOKENS.test(token) || new Set(token).size < MIN_DISTINCT || isPeriodic(token)) {
    throw new SQLOrbitConfigError(`auth.token looks like a placeholder or repeats itself; use a randomly generated value (${GENERATE_HINT})`);
  }
  if (isMostlySequential(token) || HUMAN_WORDS.some((w) => lower.includes(w))) {
    throw new SQLOrbitConfigError(`auth.token looks hand-written (keyboard sequence or common word); use a randomly generated value (${GENERATE_HINT})`);
  }
  if (RETIRED_DEVELOPMENT_VALUES.has(digest(token).toString('hex'))) {
    throw new SQLOrbitConfigError(`auth.token is a retired development value and is refused; use a newly generated value (${GENERATE_HINT})`);
  }
}

/** Constant-time comparison of a presented token against the configured one. */
export function tokenMatches(presented: unknown, expected: string): boolean {
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > MAX_TOKEN_LENGTH) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

function requirePositiveInteger(name: string, value: unknown, max = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    throw new SQLOrbitConfigError(`${name} must be an integer between 1 and ${max} (got ${typeof value === 'number' ? String(value) : typeof value})`);
  }
}

/**
 * In-memory session store. Session ids are random 256-bit values; only their
 * SHA-256 is kept. Bounded: the oldest session is dropped beyond `maxSessions`.
 */
export class SessionStore {
  private readonly sessions = new Map<string, number>(); // hash -> expiresAt

  constructor(
    private readonly ttlMs: number,
    private readonly maxSessions = 50,
  ) {
    requirePositiveInteger('session lifetime', ttlMs);
    requirePositiveInteger('maxSessions', maxSessions);
  }

  create(now = Date.now()): string {
    const id = randomBytes(32).toString('base64url');
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    this.sessions.set(digest(id).toString('hex'), now + this.ttlMs);
    return id;
  }

  isValid(id: string | undefined, now = Date.now()): boolean {
    if (!id || id.length > 128) return false;
    const key = digest(id).toString('hex');
    const expires = this.sessions.get(key);
    if (expires === undefined) return false;
    if (expires <= now) {
      this.sessions.delete(key);
      return false;
    }
    return true;
  }

  destroy(id: string | undefined): void {
    if (id) this.sessions.delete(digest(id).toString('hex'));
  }

  get size(): number {
    return this.sessions.size;
  }
}

interface FailureWindow {
  count: number;
  resetAt: number;
}

/** A window in its table's expiry list. */
interface FailureEntry extends FailureWindow {
  readonly key: string;
  prev: FailureEntry | undefined;
  next: FailureEntry | undefined;
}

/**
 * Fixed-window failure counts per key, at most `maxEntries`. An entry stays until its window ends:
 * entries are never evicted early, so filling the table cannot unlock a key or refresh its budget.
 *
 * Every operation does a fixed number of steps, however many entries the table holds or have expired
 * (SA-02): no method loops. The map finds an entry by key and is never iterated (V8 steps over the
 * slots of deleted entries, so even reading its first key can cost more than one step). Expiry order
 * is a linked list instead: all windows have the same length, so entries are appended in expiry order.
 * What is not bounded this way is the engine's own work: a map that grows or shrinks is now and then
 * resized inside one call, at a cost bounded by the table size.
 *
 * Invariants: the list holds exactly the map's entries; `head` is the oldest and `tail` the newest,
 * both undefined when the table is empty; `latestReset` is at least every entry's `resetAt`.
 */
class FailureTable {
  private entries = new Map<string, FailureEntry>();
  private head: FailureEntry | undefined;
  private tail: FailureEntry | undefined;
  private latestReset = -Infinity;

  constructor(
    private readonly maxEntries: number,
    private readonly windowMs: number,
  ) {}

  /** The live window of `key`, if any; an expired one is dropped. */
  get(key: string, now: number): FailureWindow | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.resetAt > now) return entry;
    if (entry) this.remove(entry);
    return undefined;
  }

  get full(): boolean {
    return this.entries.size >= this.maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  open(key: string, now: number): void {
    this.delete(key); // appended, never updated in place, to keep window order
    const entry: FailureEntry = { key, count: 1, resetAt: now + this.windowMs, prev: this.tail, next: undefined };
    if (this.tail) this.tail.next = entry;
    else this.head = entry;
    this.tail = entry;
    this.entries.set(key, entry);
    // The maximum, not the newest: after the clock was set back, the newest window is not the last to end.
    this.latestReset = Math.max(this.latestReset, entry.resetAt);
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (entry) this.remove(entry);
  }

  /**
   * Drops the oldest entry if it has expired, or the whole table at once if every window has ended.
   * One entry per call is enough: after it the table is below `maxEntries`, so while the clock runs
   * forward the table is `full` only when every entry is live, and a call opens at most one entry.
   */
  reclaim(now: number): void {
    if (!this.head) return;
    if (this.latestReset <= now) {
      this.entries = new Map();
      this.head = this.tail = undefined;
      this.latestReset = -Infinity;
    } else if (this.head.resetAt <= now) this.remove(this.head);
  }

  private remove(entry: FailureEntry): void {
    this.entries.delete(entry.key);
    if (entry.prev) entry.prev.next = entry.next;
    else this.head = entry.next;
    if (entry.next) entry.next.prev = entry.prev;
    else this.tail = entry.prev;
  }
}

/**
 * The network a rate-limit key (see {@link clientKey}) belongs to: the IPv4 /24 or the IPv6 /48.
 * Identifiers that are not addresses (a custom `clientAddress`, "unknown") all share one.
 */
export function networkKey(key: string): string {
  if (isIPv4(key)) return `${key.slice(0, key.lastIndexOf('.'))}.0/24`;
  if (key.endsWith('::/64')) return `${key.slice(0, -5).split(':').slice(0, 3).join(':')}::/48`;
  return 'other';
}

/**
 * Fixed-window failed-login limiter per client address, bounded in size (SEC4-06, SA-02).
 *
 * Three levels, each with the same `maxFailures` per window:
 *  1. Up to `maxEntries` addresses have an entry of their own.
 *  2. While that table is full, an address without an entry counts against its network (IPv4 /24,
 *     IPv6 /48; see {@link networkKey}), up to `maxNetworks` networks. An attacker's addresses use
 *     up only their own networks' budgets: a client in any other network can still log in.
 *  3. While both tables are full, the remaining addresses share one window: a lockout of every new
 *     client then needs addresses in more than `maxNetworks` distinct networks.
 * No entry is evicted early (filling a table never unlocks anyone). Expired ones are reclaimed by later
 * attempts, at most one per table and call unless all have expired; there is no timer.
 * Memory is `maxEntries + maxNetworks + 1` windows; the guesses one window allows are at most
 * `(maxEntries + maxNetworks + 1) × maxFailures`.
 */
export class LoginRateLimiter {
  private readonly addresses: FailureTable;
  private readonly networks: FailureTable;
  private overflow: FailureWindow | undefined;

  constructor(
    private readonly maxFailures: number,
    private readonly windowMs: number,
    maxEntries = 1000,
    maxNetworks = 4096,
  ) {
    requirePositiveInteger('maxFailedLogins', maxFailures);
    requirePositiveInteger('login window', windowMs);
    requirePositiveInteger('login limiter table size', maxEntries);
    requirePositiveInteger('login limiter network table size', maxNetworks);
    this.addresses = new FailureTable(maxEntries, windowMs);
    this.networks = new FailureTable(maxNetworks, windowMs);
  }

  isLocked(address: string, now = Date.now()): boolean {
    const entry = this.windowOf(address, now);
    return entry !== undefined && entry.count >= this.maxFailures;
  }

  recordFailure(address: string, now = Date.now()): void {
    const entry = this.windowOf(address, now);
    if (entry) entry.count++;
    else if (!this.addresses.full) this.addresses.open(address, now);
    else if (!this.networks.full) this.networks.open(networkKey(address), now);
    else this.overflow = { count: 1, resetAt: now + this.windowMs };
  }

  reset(address: string): void {
    this.addresses.delete(address);
  }

  /** Seconds until a locked address may try again (at least 1). */
  retryAfterSeconds(address: string, now = Date.now()): number {
    const entry = this.windowOf(address, now);
    return entry ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 1;
  }

  /** Addresses with an entry of their own, expired ones not reclaimed yet included. */
  get size(): number {
    return this.addresses.size;
  }

  /** Networks with an entry (level 2), expired ones not reclaimed yet included. */
  get networkSize(): number {
    return this.networks.size;
  }

  /**
   * The window `address` counts against: its own entry; else, while the address table is full,
   * its network's entry; else, while the network table is full too, the shared window. At
   * most one expired entry of each table is reclaimed first (all of them, when all have expired).
   */
  private windowOf(address: string, now: number): FailureWindow | undefined {
    this.addresses.reclaim(now);
    this.networks.reclaim(now);
    const own = this.addresses.get(address, now);
    if (own) return own;
    if (!this.addresses.full) return undefined;
    const network = this.networks.get(networkKey(address), now);
    if (network) return network;
    if (!this.networks.full) return undefined;
    if (this.overflow && this.overflow.resetAt <= now) this.overflow = undefined;
    return this.overflow;
  }
}

/**
 * Token bucket per authenticated principal for the dashboard's diagnostic API: up to `burst`
 * requests at once, then `perSecond`. Each principal has its own bucket, so one client polling
 * too fast is refused without affecting other users. Bounded: beyond `maxEntries` principals the
 * least recently used bucket is dropped.
 */
export class RequestRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly perSecond: number,
    private readonly maxEntries = 1000,
  ) {}

  /** Takes one request from `key`'s budget; false when it is used up. */
  take(key: string, now = Date.now()): boolean {
    let bucket = this.buckets.get(key);
    if (bucket) {
      this.buckets.delete(key); // re-inserted below: Map order is least recently used first
      if (now > bucket.at) bucket.tokens = Math.min(this.burst, bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond);
      bucket.at = now;
    } else {
      if (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      bucket = { tokens: this.burst, at: now };
    }
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /** Seconds until `key` may make its next request (at least 1). */
  retryAfterSeconds(key: string): number {
    const bucket = this.buckets.get(key);
    return bucket ? Math.max(1, Math.ceil(((1 - bucket.tokens) / this.perSecond))) : 1;
  }

  clear(): void {
    this.buckets.clear();
  }

  get size(): number {
    return this.buckets.size;
  }
}

/** The one limiter identity of every loopback address (G1-02). */
const LOOPBACK_KEY = '127.0.0.1';

/** Longest client identifier kept as a key of its own (IPv6 text is at most 45 characters). */
const MAX_CLIENT_KEY_LENGTH = 64;

/**
 * Rate-limiter key for a client address. IPv4-mapped IPv6 addresses become
 * plain IPv4, and IPv6 addresses are grouped by their /64 prefix: a single
 * host or customer usually controls a whole /64, so rotating addresses
 * inside it must not reset the failure budget. Every loopback address (127.0.0.0/8, ::1 in any
 * spelling, ::ffff:127.x.x.x) is one key, "127.0.0.1": a local process can bind any of 16.7 M
 * loopback source addresses, which would otherwise be as many identities (G1-02). A missing
 * address, or a value longer than 64 characters, is "unknown".
 */
export function clientKey(address: string | undefined): string {
  if (!address) return 'unknown';
  let a = address.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone !== -1) a = a.slice(0, zone);
  if (isLoopbackAddress(a)) return LOOPBACK_KEY;
  if (a.startsWith('::ffff:') && isIPv4(a.slice(7))) return a.slice(7);
  // Other identifiers from a custom clientAddress are kept, but an overlong one (such as a raw
  // header a misconfigured setting passes through) shares one key, so no key is large.
  if (!isIPv6(a)) return a.length <= MAX_CLIENT_KEY_LENGTH ? a : 'unknown';
  const [head = '', tail] = a.split('::');
  const groups = (s: string) => (s ? s.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : []);
  const h = groups(head);
  const t = tail === undefined ? [] : groups(tail);
  const full = tail === undefined ? h : [...h, ...new Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${full
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}

/** Name-value pairs of a Cookie header, in order. */
function* cookiePairs(header: string | string[] | undefined): Generator<[string, string]> {
  const raw = Array.isArray(header) ? header.join(';') : header;
  if (!raw) return;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    yield [name, value];
  }
}

/** The first value of each cookie, in an object without a prototype. */
export function parseCookies(header: string | string[] | undefined): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [name, value] of cookiePairs(header)) if (!Object.hasOwn(out, name)) out[name] = value;
  return out;
}

/**
 * Every value of cookie `name`, in header order, at most `max`. A browser sends several cookies of
 * one name when they differ in Path or Domain (longest path first), e.g. one planted by another
 * port of the same host (security assessment SA-08), so the caller must not rely on the first.
 */
export function cookieValues(header: string | string[] | undefined, name: string, max: number): string[] {
  const values: string[] = [];
  for (const [n, value] of cookiePairs(header)) {
    if (n !== name) continue;
    values.push(value);
    if (values.length >= max) break;
  }
  return values;
}

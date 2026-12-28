import { createHash } from 'node:crypto';
import { onReset, type SQLOrbit } from '../collector';
import { fingerprintDetails } from '../analysis/analyzer';
import { assertOptionalFunction, ownOptions, SQLOrbitConfigError } from '../options';
import { clientKey, cookieValues, LoginRateLimiter, RequestRateLimiter, SessionStore, tokenMatches, validateToken } from './auth';
import { checkHost, formatHost, HostAllowList } from './host';
import { networkRefusal, type NetworkRefusal } from './network';

/**
 * Framework-independent dashboard request handler.
 *
 * Every dashboard route, including static assets and the JSON API, goes
 * through {@link DashboardHandler.handle}, so the UI and the API share one
 * authorization path and neither can be reached around the other.
 */

export type DashboardRoute =
  | 'index'
  | 'login-page'
  | 'login-submit'
  | 'logout'
  | 'asset'
  | 'api-snapshot'
  | 'api-fingerprint'
  | 'api-request'
  | 'api-reset';

export interface DashboardRequest {
  route: DashboardRoute;
  /** Absolute URL path of the dashboard root, without trailing slash (e.g. "/__sqlorbit" or "/api/__sqlorbit"). */
  basePath: string;
  headers: Record<string, string | string[] | undefined>;
  /**
   * Every Host header line of the request, in order (see `hostHeaderValues(req.rawHeaders)`), so
   * that a repeated Host is refused. Default: `headers.host`.
   */
  hosts?: readonly string[];
  /** The request target as received (Node's `req.originalUrl ?? req.url`); an absolute-form target is refused. */
  target?: string;
  /** Parsed body (object) or raw text. Only used by login. */
  body?: unknown;
  /**
   * Client identifier for the login and API limiters: the TCP peer address, or what the
   * integration's `clientAddress` / `trust proxy` setting reports behind a proxy.
   */
  remoteAddress?: string;
  /**
   * The connection's own peer address (`req.socket.remoteAddress`), never a header value. Decides
   * whether the request is local (SA-02): unless `allowRemote` is set, a request without one, from
   * a non-loopback peer or carrying a proxy forwarding header is refused before anything else.
   */
  peerAddress?: string;
  /**
   * Whether the request arrived over HTTPS, for the cookie's `Secure` flag. Integrations pass the
   * framework's own view where it has one (Express `req.secure`, which follows `trust proxy`), else
   * whether the socket is TLS. A raw X-Forwarded-Proto header is never believed.
   */
  secure: boolean;
  /** Route parameter: asset name, fingerprint or request id. */
  param?: string;
  /** Query-string values, only `error` on the login page is read. */
  query?: Record<string, unknown>;
  /** Framework request object, passed to `authorize`. */
  raw: unknown;
}

export interface DashboardResponse {
  status: number;
  headers: Record<string, string>;
  /** Extra Set-Cookie values. */
  cookies?: string[];
  body: string | Buffer;
}

export interface DashboardAsset {
  contentType: string;
  body: Buffer;
}

export interface DashboardAssetSource {
  get(name: string): DashboardAsset | undefined;
}

export interface DashboardAuthOptions {
  /**
   * Shared secret for the built-in login. At least 24 characters, randomly
   * generated, supplied by the application (e.g. from an environment
   * variable). There is no default.
   */
  token?: string;
  /**
   * Application-provided authorization, called with the framework request for
   * every dashboard route (UI, assets and API). Return true to allow.
   * When combined with `token`, both must pass.
   */
  authorize?: (request: unknown) => boolean | Promise<boolean>;
  /** Login session lifetime in milliseconds: an integer from 1 000 (1 second) to 604 800 000 (7 days). Default: 8 hours. */
  sessionTtlMs?: number;
  /**
   * Mark the session cookie Secure: `true`, `false` or "auto" (default), which follows
   * {@link DashboardRequest.secure}. Behind a TLS-terminating proxy that the framework does not
   * know about, set `true`.
   */
  cookieSecure?: 'auto' | boolean;
  /**
   * Failed logins allowed per client address per 15 minutes: an integer from 1 to 1 000. Default: 10.
   * Up to 1 000 addresses are tracked one by one; beyond that, addresses share their network's
   * budget (IPv4 /24, IPv6 /48; up to 4 096 networks), and beyond that one budget of this size.
   */
  maxFailedLogins?: number;
}

/** Bounds of {@link DashboardAuthOptions.sessionTtlMs}. */
export const SESSION_TTL_LIMITS = { min: 1000, max: 7 * 24 * 60 * 60 * 1000, default: 8 * 60 * 60 * 1000 } as const;
/** Bounds of {@link DashboardAuthOptions.maxFailedLogins}. */
export const FAILED_LOGIN_LIMITS = { min: 1, max: 1000, default: 10 } as const;

export const SESSION_COOKIE = 'sqlorbit_session';
export const CSRF_HEADER = 'x-sqlorbit-csrf';

const DASHBOARD_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; " +
  "base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const BASE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, max-age=0',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex, nofollow',
  Vary: 'Origin, Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest',
};

const LOGIN_CSS =
  ':root{color-scheme:light dark;--bg:#f6f7f9;--fg:#1b1f24;--muted:#5b6470;--card:#fff;--line:#d9dde3;--accent:#2f5bd3;--err:#b42318}' +
  '@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e7e9ee;--muted:#9aa3af;--card:#171a20;--line:#2a2f38;--accent:#7c9cff;--err:#ff8a80}}' +
  '*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);' +
  'font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:16px}' +
  'main{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}' +
  'h1{font-size:20px;margin:0 0 4px}p{color:var(--muted);margin:0 0 20px;font-size:14px}' +
  'label{display:block;font-weight:600;font-size:13px;margin-bottom:6px}' +
  'input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);font:inherit}' +
  'input:focus{outline:2px solid var(--accent);outline-offset:1px}' +
  'button{margin-top:16px;width:100%;padding:10px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}' +
  '.err{color:var(--err);font-size:13px;margin:12px 0 0}';

const LOGIN_CSS_HASH = createHash('sha256').update(LOGIN_CSS).digest('base64');
const LOGIN_CSP = `default-src 'none'; style-src 'sha256-${LOGIN_CSS_HASH}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;

const LOGIN_MESSAGES: Record<string, string> = {
  invalid: 'Invalid token.',
  locked: 'Too many failed attempts. Try again later.',
  expired: 'Your session has expired. Sign in again.',
};

function loginPage(errorKey: string | undefined): string {
  // Fixed strings only, never echoed input; own keys only, so "constructor" etc. render nothing.
  const message = errorKey && Object.hasOwn(LOGIN_MESSAGES, errorKey) ? LOGIN_MESSAGES[errorKey] : undefined;
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<meta name="referrer" content="no-referrer"><title>SQLOrbit sign in</title><style>${LOGIN_CSS}</style></head><body><main>` +
    '<h1>SQLOrbit</h1><p>Enter the dashboard access token configured for this application.</p>' +
    '<form method="post" action="login" autocomplete="off"><label for="token">Access token</label>' +
    '<input id="token" name="token" type="password" required autofocus autocomplete="current-password">' +
    '<button type="submit">Sign in</button>' +
    (message ? `<p class="err" role="alert">${message}</p>` : '') +
    '</form></main></body></html>'
  );
}

function header(headers: DashboardRequest['headers'], name: string): string | undefined {
  const v = Object.hasOwn(headers, name) ? headers[name] : undefined;
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Same-origin check for state-changing requests. Browsers send
 * Sec-Fetch-Site and/or Origin on cross-site POSTs; non-browser clients
 * (curl, tests) send neither and are not subject to CSRF.
 */
export function isSameOrigin(headers: DashboardRequest['headers']): boolean {
  const site = header(headers, 'sec-fetch-site');
  if (site !== undefined) return site === 'same-origin';
  const origin = header(headers, 'origin');
  if (origin === undefined) return true;
  const host = header(headers, 'host');
  if (!host || origin === 'null') return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Fetch Metadata resource isolation (security assessment SA-03). A page on another origin, which
 * includes another port of the same host (a same-site request that carries the SameSite=Strict
 * cookie), may navigate to the dashboard's pages but never read them or the API, whatever CORS
 * headers the application adds. Without Fetch Metadata (older browsers) a foreign Origin is
 * refused; non-browser clients send neither header.
 */
export function isCrossOriginRead(headers: DashboardRequest['headers'], route: DashboardRoute): boolean {
  const site = header(headers, 'sec-fetch-site');
  if (site !== undefined) {
    if (site === 'same-origin' || site === 'none') return false;
    const dest = header(headers, 'sec-fetch-dest');
    const navigation = header(headers, 'sec-fetch-mode') === 'navigate' && (dest === undefined || dest === 'document');
    return !(navigation && (route === 'index' || route === 'login-page'));
  }
  const origin = header(headers, 'origin');
  if (origin === undefined) return false;
  const host = header(headers, 'host');
  if (!host || origin === 'null') return true;
  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}

/** Routes that only read; the others change state and have their own CSRF checks. */
const READ_ROUTES = new Set<DashboardRoute>(['index', 'login-page', 'asset', 'api-snapshot', 'api-fingerprint', 'api-request']);

/** Session cookie values checked per request: a browser holds at most a few of one name (one per matching Path and Domain). */
const MAX_SESSION_COOKIES = 16;

function readToken(body: unknown): unknown {
  if (body && typeof body === 'object') return Object.hasOwn(body, 'token') ? (body as Record<string, unknown>).token : undefined;
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'token') ? (parsed as Record<string, unknown>).token : undefined;
      } catch {
        return undefined;
      }
    }
    return new URLSearchParams(trimmed).get('token') ?? undefined;
  }
  return undefined;
}

/** A successful statement's fingerprint (16 hex digits; "r" and 16 under restricted capture, M4) or a failed statement's ("x" and 32 hex digits). */
const FINGERPRINT_RE = /^(?:r?[0-9a-f]{16}|x[0-9a-f]{32})$/;
const REQUEST_ID_RE = /^[0-9a-z]{1,8}-[0-9a-z]{1,13}$/;
const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface DashboardHandlerOptions {
  auth: DashboardAuthOptions;
  assets: DashboardAssetSource;
  /** Called when `authorize` throws; the request is denied either way. */
  onAuthorizeError?: (error: unknown) => void;
  /**
   * Host names the dashboard answers to, compared exactly (case-insensitive), each with an
   * optional port: `["dashboard.example.com", "10.0.0.5:8080"]`. Replaces the default, which is
   * loopback only (`localhost`, `127.0.0.1`, `[::1]` on any port). Requests naming another host,
   * or a missing, repeated or malformed Host, are refused before authentication.
   * X-Forwarded-Host is never read.
   */
  allowedHosts?: readonly string[];
  /** Called with a well-formed Host that is not allowed (never with a malformed value). */
  onHostRejected?: (host: string) => void;
  /**
   * Serve requests that are not local (SA-02). Default: false, so the dashboard answers only
   * connections from a loopback peer address that carry no proxy forwarding header, whether it
   * has its own server or is mounted in an application listening on every interface. With
   * `true`, the Host check, authentication, sessions, CSRF and origin checks and the limiters
   * still apply; restrict who can reach the dashboard (SECURITY.md, "Network exposure and remote
   * access").
   */
  allowRemote?: boolean;
  /** Called when a request is refused as not local, with the reason (never with an address). */
  onRemoteRejected?: (reason: NetworkRefusal) => void;
  /**
   * How long a built snapshot (and the analysis behind it and behind fingerprint details) is
   * served to every authenticated dashboard request before it is rebuilt. Default: 1000 ms.
   * A reset (`/api/reset`, `sqlOrbit.reset()`) always invalidates it.
   */
  snapshotMaxAgeMs?: number;
  /**
   * Requests to the diagnostic API (snapshot, fingerprint and request details) allowed per
   * authenticated principal: `burst` at once, then `perSecond`. A principal is a login session,
   * or the client address for bearer tokens and `authorize`-only access. Default: 20, then 2/s.
   */
  apiRateLimit?: { burst?: number; perSecond?: number };
  /** Clock, for tests. Default: `Date.now`. */
  now?: () => number;
}

/** Default for {@link DashboardHandlerOptions.snapshotMaxAgeMs}. */
export const SNAPSHOT_MAX_AGE_MS = 1000;
/** Defaults for {@link DashboardHandlerOptions.apiRateLimit}. */
export const API_RATE_LIMIT = { burst: 20, perSecond: 2 } as const;

const DIAGNOSTIC_ROUTES = new Set<DashboardRoute>(['api-snapshot', 'api-fingerprint', 'api-request']);

/** An option value for an error message: numbers and short strings as given, anything else by type. */
function describe(value: unknown): string {
  if (typeof value === 'number') return String(value);
  return value === null ? 'null' : `a ${typeof value}`;
}

export class DashboardHandler {
  private readonly sessions: SessionStore;
  private readonly limiter: LoginRateLimiter;
  private readonly token?: string;
  private readonly authorize?: DashboardAuthOptions['authorize'];
  private readonly now: () => number;
  private readonly snapshotMaxAgeMs: number;
  /** The last snapshot response body of this handler's SQLOrbit; one entry, dropped on close. */
  private snapshotCache: { at: number; generation: number; body: Buffer } | undefined;
  private readonly apiLimiter: RequestRateLimiter;
  private readonly allowedHosts: HostAllowList;
  private readonly allowRemote: boolean;
  private readonly options: DashboardHandlerOptions;
  private readonly sessionTtlMs: number;
  private readonly cookieSecure: 'auto' | boolean;

  constructor(
    private readonly lens: SQLOrbit,
    handlerOptions: DashboardHandlerOptions,
  ) {
    // Own properties only (SA-05): a polluted Object.prototype supplies no token, host or limit.
    const options = ownOptions(handlerOptions) as DashboardHandlerOptions;
    const auth = ownOptions(options.auth);
    this.options = options;
    const { token, authorize } = auth;
    if (token === undefined && authorize === undefined) {
      throw new SQLOrbitConfigError(
        'the dashboard requires authentication. Provide auth.token (a random secret from your environment) ' +
          'and/or auth.authorize (your application\'s own authorization check).',
      );
    }
    if (token !== undefined) validateToken(token);
    if (authorize !== undefined && typeof authorize !== 'function') throw new SQLOrbitConfigError('auth.authorize must be a function');
    this.token = token;
    this.authorize = authorize;
    // Every option a request will call is checked now, not when the first request fails (G1-I5).
    for (const name of ['onAuthorizeError', 'onHostRejected', 'onRemoteRejected', 'now'] as const) assertOptionalFunction(name, options[name]);
    if (options.assets === null || typeof options.assets !== 'object' || typeof options.assets.get !== 'function') {
      throw new SQLOrbitConfigError('assets must be an object with a get(name) function');
    }
    if (options.apiRateLimit !== undefined && (options.apiRateLimit === null || typeof options.apiRateLimit !== 'object')) {
      throw new SQLOrbitConfigError('apiRateLimit must be an object ({ burst, perSecond })');
    }
    // Parsed and frozen here: later changes to the caller's array, or another instance's list, do not apply.
    this.allowedHosts = new HostAllowList(options.allowedHosts);
    const allowRemote: unknown = options.allowRemote === undefined ? false : options.allowRemote;
    if (typeof allowRemote !== 'boolean') throw new SQLOrbitConfigError(`allowRemote must be true or false (got ${describe(allowRemote)})`);
    this.allowRemote = allowRemote;
    const maxAge = options.snapshotMaxAgeMs ?? SNAPSHOT_MAX_AGE_MS;
    if (!Number.isFinite(maxAge) || maxAge < 0) throw new SQLOrbitConfigError('snapshotMaxAgeMs must be a non-negative number');
    this.snapshotMaxAgeMs = maxAge;
    this.now = options.now ?? (() => Date.now()); // read at call time, so a stubbed Date.now applies
    const apiRateLimit = ownOptions(options.apiRateLimit);
    const burst = apiRateLimit.burst ?? API_RATE_LIMIT.burst;
    const perSecond = apiRateLimit.perSecond ?? API_RATE_LIMIT.perSecond;
    if (!Number.isInteger(burst) || burst < 1) throw new SQLOrbitConfigError('apiRateLimit.burst must be a positive integer');
    if (!Number.isFinite(perSecond) || perSecond <= 0) throw new SQLOrbitConfigError('apiRateLimit.perSecond must be a positive number');
    this.apiLimiter = new RequestRateLimiter(burst, perSecond);
    // A reset discards the data the cached body was built from: it must not stay in memory until the next snapshot request (PRD-17).
    const offReset = onReset(lens, () => {
      this.snapshotCache = undefined;
    });
    lens.onClose(() => {
      offReset();
      this.snapshotCache = undefined;
      this.apiLimiter.clear();
    });
    // SA-04: a string, NaN or Infinity would make sessions never expire or disable the limiter.
    // `undefined` means "use the default"; anything else, null included, must be valid.
    const ttl: unknown = auth.sessionTtlMs === undefined ? SESSION_TTL_LIMITS.default : auth.sessionTtlMs;
    if (!Number.isInteger(ttl) || (ttl as number) < SESSION_TTL_LIMITS.min || (ttl as number) > SESSION_TTL_LIMITS.max) {
      throw new SQLOrbitConfigError(`auth.sessionTtlMs must be an integer number of milliseconds from ${SESSION_TTL_LIMITS.min} to ${SESSION_TTL_LIMITS.max} (got ${describe(ttl)})`);
    }
    const maxFailed: unknown = auth.maxFailedLogins === undefined ? FAILED_LOGIN_LIMITS.default : auth.maxFailedLogins;
    if (!Number.isInteger(maxFailed) || (maxFailed as number) < FAILED_LOGIN_LIMITS.min || (maxFailed as number) > FAILED_LOGIN_LIMITS.max) {
      throw new SQLOrbitConfigError(`auth.maxFailedLogins must be an integer from ${FAILED_LOGIN_LIMITS.min} to ${FAILED_LOGIN_LIMITS.max} (got ${describe(maxFailed)})`);
    }
    const cookieSecure: unknown = auth.cookieSecure === undefined ? 'auto' : auth.cookieSecure;
    if (cookieSecure !== 'auto' && typeof cookieSecure !== 'boolean') {
      throw new SQLOrbitConfigError(`auth.cookieSecure must be "auto", true or false (got ${describe(cookieSecure)})`);
    }
    this.sessionTtlMs = ttl as number;
    this.cookieSecure = cookieSecure;
    this.sessions = new SessionStore(this.sessionTtlMs);
    this.limiter = new LoginRateLimiter(maxFailed as number, 15 * 60 * 1000);
  }

  async handle(req: DashboardRequest): Promise<DashboardResponse> {
    try {
      return this.rejectClosed() ?? (await this.handleUnsafe(req));
    } catch {
      return this.json(500, { error: 'internal_error' });
    }
  }

  /**
   * The refusal for a request whose Host is missing, repeated, malformed or not allowed, or
   * `undefined` when it may proceed. {@link handle} checks this first; integrations also call it
   * before reading a request body or running framework guards.
   */
  rejectHost(req: Pick<DashboardRequest, 'headers' | 'hosts' | 'target'>): DashboardResponse | undefined {
    const fallback = req.headers.host;
    const values = req.hosts ?? (fallback === undefined ? [] : Array.isArray(fallback) ? fallback : [fallback]);
    const result = checkHost(values, req.target, this.allowedHosts);
    if (result.ok) return undefined;
    if (result.reason === 'invalid_host') return this.json(400, { error: 'invalid_host' });
    try {
      this.options.onHostRejected?.(formatHost(result.host));
    } catch {
      // A failing callback must not change the refusal.
    }
    return this.json(403, { error: 'host_not_allowed' });
  }

  /**
   * 404 once this handler's SQLOrbit is closed (or disabled), else `undefined` (G1-07). Routes a
   * framework cannot remove (NestJS controllers) then answer like unknown paths and serve nothing.
   */
  rejectClosed(): DashboardResponse | undefined {
    return this.lens.enabled ? undefined : this.json(404, { error: 'not_found' });
  }

  /**
   * The refusal for a request that is not local while remote access is disabled (SA-02), or
   * `undefined` when it may proceed. {@link handle} checks this before anything else; integrations
   * also call it before reading a request body or running framework guards.
   */
  rejectNetwork(req: Pick<DashboardRequest, 'peerAddress' | 'headers'>): DashboardResponse | undefined {
    if (this.allowRemote) return undefined;
    // Own property only (SA-05): a polluted Object.prototype must not supply a loopback peer.
    const reason = networkRefusal(Object.hasOwn(req, 'peerAddress') ? req.peerAddress : undefined, req.headers);
    if (reason === undefined) return undefined;
    try {
      this.options.onRemoteRejected?.(reason);
    } catch {
      // A failing callback must not change the refusal.
    }
    return this.json(403, { error: 'remote_access_disabled' });
  }

  private async handleUnsafe(req: DashboardRequest): Promise<DashboardResponse> {
    // 0. Network access first (SA-02): a client that is not local, whatever Host or forwarded
    // headers it sends, reaches neither the Host check's log, authorize(), the limiters nor data.
    const remote = this.rejectNetwork(req);
    if (remote) return remote;
    // Then Host: a rebinding page must not reach authorize(), the login limiter or any data.
    const refused = this.rejectHost(req);
    if (refused) return refused;
    // Then cross-origin reads (SA-03), before authorize() runs: CORS headers the application adds
    // must not turn a browser on another origin, or another port of this host, into a reader.
    if (READ_ROUTES.has(req.route) && isCrossOriginRead(req.headers, req.route)) return this.json(403, { error: 'cross_origin_refused' });
    // State changes (login, logout, reset) from another origin, here too, before authorize(), any
    // token comparison and the login limiter (G1-01): bearer attempts from a page on another site, or
    // another port of this host, would otherwise spend the user's login budget whenever the
    // application's CORS answers the preflight. The CSRF header is checked after authentication.
    if (!READ_ROUTES.has(req.route) && !isSameOrigin(req.headers)) return this.json(403, { error: 'csrf_check_failed' });

    // 1. Application-provided authorization gates every route, including login.
    if (this.authorize) {
      let allowed = false;
      try {
        allowed = (await this.authorize(req.raw)) === true;
      } catch (err) {
        this.options.onAuthorizeError?.(err);
        allowed = false;
      }
      if (!allowed) return this.json(403, { error: 'forbidden' });
    }

    // 2. Built-in token login (only when a token is configured).
    if (req.route === 'login-page' || req.route === 'login-submit') {
      if (!this.token) return this.json(404, { error: 'not_found' });
      return req.route === 'login-page' ? this.loginPage(req) : this.loginSubmit(req);
    }

    // Every session cookie of this name counts, not only the first (SA-08): another port of the same
    // host can plant one with a longer Path, which the browser then sends first.
    const presented = cookieValues(req.headers.cookie, SESSION_COOKIE, MAX_SESSION_COOKIES);
    const now = this.now();
    const sessionId = presented.find((id) => this.sessions.isValid(id, now));
    // Who the diagnostic API's rate limit applies to: the login session, else the client address.
    let principal = `address:${clientKey(req.remoteAddress)}`;
    if (this.token) {
      // A valid session is never throttled, so a lockout caused by someone else on the same
      // address cannot sign out a user who is already logged in.
      let authenticated = sessionId !== undefined;
      if (authenticated) principal = `session:${createHash('sha256').update(sessionId as string).digest('hex')}`;
      const auth = header(req.headers, 'authorization');
      const bearer = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : undefined;
      if (!authenticated && bearer !== undefined) {
        // Bearer attempts share the failed-login budget of the login form, checked before comparing.
        const address = clientKey(req.remoteAddress);
        if (this.limiter.isLocked(address, this.now())) return this.tooManyAttempts(address);
        authenticated = tokenMatches(bearer, this.token);
        if (!authenticated) this.limiter.recordFailure(address, this.now());
      }
      if (!authenticated) {
        if (req.route === 'index') return this.redirect(`${req.basePath}/login${presented.some((v) => v !== '') ? '?error=expired' : ''}`);
        const res = this.json(401, { error: 'unauthorized' });
        res.headers['WWW-Authenticate'] = 'Bearer realm="SQLOrbit"';
        return res;
      }
    }

    // 3. Authenticated routes. The diagnostic API is rate limited per principal, after
    // authentication, so unauthenticated requests cannot use up anyone's budget.
    if (DIAGNOSTIC_ROUTES.has(req.route) && !this.apiLimiter.take(principal, this.now())) {
      const res = this.json(429, { error: 'too_many_requests' });
      res.headers['Retry-After'] = String(this.apiLimiter.retryAfterSeconds(principal));
      return res;
    }
    switch (req.route) {
      case 'index': {
        const asset = this.options.assets.get('index.html');
        if (!asset) return this.json(503, { error: 'dashboard_assets_missing' });
        return { status: 200, headers: { ...this.baseHeaders(asset.contentType), 'Content-Security-Policy': DASHBOARD_CSP }, body: asset.body };
      }
      case 'asset': {
        const name = req.param ?? '';
        const asset = ASSET_RE.test(name) && name !== 'index.html' ? this.options.assets.get(name) : undefined;
        if (!asset) return this.json(404, { error: 'not_found' });
        return { status: 200, headers: { ...this.baseHeaders(asset.contentType), 'Content-Security-Policy': DASHBOARD_CSP }, body: asset.body };
      }
      case 'api-snapshot':
        return this.jsonBody(200, this.snapshotBody());
      case 'api-fingerprint': {
        const fp = req.param ?? '';
        const details = FINGERPRINT_RE.test(fp)
          ? fingerprintDetails(this.lens.store, this.lens.options, fp, this.now(), this.snapshotMaxAgeMs)
          : undefined;
        return details ? this.json(200, details) : this.json(404, { error: 'not_found' });
      }
      case 'api-request': {
        const id = req.param ?? '';
        const details = REQUEST_ID_RE.test(id) ? this.lens.request(id) : undefined;
        return details ? this.json(200, details) : this.json(404, { error: 'not_found' });
      }
      case 'api-reset':
      case 'logout': {
        if (!isSameOrigin(req.headers) || header(req.headers, CSRF_HEADER) !== '1') return this.json(403, { error: 'csrf_check_failed' });
        if (req.route === 'api-reset') {
          this.lens.reset();
          return this.json(200, { ok: true });
        }
        this.sessions.destroy(sessionId);
        return { ...this.json(200, { ok: true }), cookies: [this.cookie(req, '', 0)] };
      }
      default:
        return this.json(404, { error: 'not_found' });
    }
  }

  private loginPage(req: DashboardRequest): DashboardResponse {
    const error = typeof req.query?.error === 'string' ? req.query.error : undefined;
    return { status: 200, headers: { ...this.baseHeaders('text/html; charset=utf-8'), 'Content-Security-Policy': LOGIN_CSP }, body: loginPage(error) };
  }

  private loginSubmit(req: DashboardRequest): DashboardResponse {
    const address = clientKey(req.remoteAddress);
    const wantsJson = (header(req.headers, 'accept') ?? '').includes('application/json');
    const fail = (status: number, key: string): DashboardResponse =>
      wantsJson ? this.json(status, { error: key }) : this.redirect(`${req.basePath}/login?error=${key}`);

    if (!isSameOrigin(req.headers)) return this.json(403, { error: 'csrf_check_failed' });
    if (this.limiter.isLocked(address, this.now())) {
      const res = fail(429, 'locked');
      res.headers['Retry-After'] = String(this.limiter.retryAfterSeconds(address, this.now()));
      return res;
    }
    if (!tokenMatches(readToken(req.body), this.token as string)) {
      this.limiter.recordFailure(address, this.now());
      return fail(401, 'invalid');
    }
    // Failures are not cleared on success: on a shared address, a legitimate login
    // would otherwise reset an attacker's budget.
    const id = this.sessions.create(this.now());
    const response = wantsJson ? this.json(200, { ok: true }) : this.redirect(`${req.basePath}/`);
    return { ...response, cookies: [this.cookie(req, id, Math.floor(this.sessionTtlMs / 1000))] };
  }

  private tooManyAttempts(address: string): DashboardResponse {
    const res = this.json(429, { error: 'too_many_attempts' });
    res.headers['Retry-After'] = String(this.limiter.retryAfterSeconds(address, this.now()));
    return res;
  }

  private cookie(req: DashboardRequest, value: string, maxAgeSeconds: number): string {
    const secure = this.cookieSecure === 'auto' ? req.secure === true : this.cookieSecure;
    return `${SESSION_COOKIE}=${value}; Path=${req.basePath || '/'}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
  }

  private baseHeaders(contentType: string): Record<string, string> {
    return { ...BASE_HEADERS, 'Content-Type': contentType };
  }

  /**
   * The snapshot response body, rebuilt at most once per `snapshotMaxAgeMs` however many
   * authenticated requests ask for it. Building is synchronous, so requests that arrive together
   * are served one after another and all but the first find the fresh entry.
   */
  private snapshotBody(): Buffer {
    const now = this.now();
    const generation = this.lens.store.generation;
    const cached = this.snapshotCache;
    if (cached && cached.generation === generation && now >= cached.at && now - cached.at < this.snapshotMaxAgeMs) return cached.body;
    const body = Buffer.from(JSON.stringify(this.lens.snapshot(now)), 'utf8');
    // After close nothing is retained: the instance's data stays readable but is not cached.
    this.snapshotCache = this.lens.closed ? undefined : { at: now, generation, body };
    return body;
  }

  private json(status: number, body: unknown): DashboardResponse {
    return this.jsonBody(status, JSON.stringify(body));
  }

  private jsonBody(status: number, body: string | Buffer): DashboardResponse {
    return {
      status,
      headers: { ...this.baseHeaders('application/json; charset=utf-8'), 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" },
      body,
    };
  }

  private redirect(location: string): DashboardResponse {
    return { status: 303, headers: { ...this.baseHeaders('text/plain; charset=utf-8'), Location: location }, body: '' };
  }
}

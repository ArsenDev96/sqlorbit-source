import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DashboardHandler,
  errorKind,
  hostHeaderValues,
  networkRefusalMessage,
  assertOptionalFunction,
  ownOptions,
  SQLOrbitConfigError,
  type DashboardAssetSource,
  type DashboardAuthOptions,
  type DashboardRequest,
  type SQLOrbit,
  type RequestContext,
} from '@sqlorbit/core';
import { loadDashboardAssets } from '@sqlorbit/dashboard';
import {
  isUnderMount,
  matchDashboard,
  matchedRoute,
  normalizeMountPath,
  plainResponse,
  readLoginBody,
  requestPathname,
  writeDashboardResponse,
} from './routing';

export interface SQLOrbitHttpLogger {
  info?(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SQLOrbitHttpOptions {
  /**
   * Serve the dashboard (M4, PRD-05). `false`: request tracking only. No dashboard handler, files, authentication,
   * sessions or limiters are created, `auth` is not required, nothing below `path` is served or reserved (such requests
   * are the application's and are tracked like any other) and {@link SQLOrbitHttp.listen} starts no server. Read the
   * diagnostics with `sqlOrbit.snapshot()` and `sqlOrbit.resources()`.
   *
   * Default: true, but false when the SQLOrbit instance uses `profile: "production"`: there the dashboard needs an
   * explicit `dashboard: true`, and then every protection below applies unchanged and it shows the same restricted data
   * as the programmatic API (SECURITY.md).
   */
  dashboard?: boolean;
  /**
   * Dashboard authentication. Required while SQLOrbit is enabled and the dashboard is served: `token` (a
   * random secret from your environment) and/or `authorize` (your own check,
   * called with the Node.js request). There is no default password. Not used with `dashboard: false`.
   */
  auth?: DashboardAuthOptions;
  /**
   * Host names the dashboard answers to (the Host header, compared exactly, with an optional
   * port), e.g. `["dashboard.example.com"]`. Default: loopback only (`localhost`, `127.0.0.1`,
   * `[::1]`), so a dashboard reached under any other name, including your application's public
   * one, answers 403 until that name is listed here. Protects network-origin restrictions against
   * DNS rebinding. X-Forwarded-Host is never read: behind a reverse proxy, forward the original
   * Host (nginx: `proxy_set_header Host $host`) or validate Host at the proxy.
   */
  allowedHosts?: string[];
  /**
   * Serve the dashboard to clients that are not on this machine (security assessment SA-02).
   * Default: false. Then every dashboard request, mounted or on a {@link SQLOrbitHttp.listen}
   * server, must come over a connection whose peer address is loopback and carry no proxy
   * forwarding header (Forwarded, Via, X-Forwarded-*, X-Real-IP, CDN client-address headers);
   * others get 403 before the Host check, authentication or the login limiter. This is not the same as binding your application
   * to loopback: the application keeps answering on every interface it listens on, only the
   * dashboard refuses. A containerized app (Docker's published ports arrive from the container
   * network) and an app behind a reverse proxy need `true`. Host validation, authentication,
   * sessions, CSRF and origin checks and the limiters still apply; restrict who can reach the
   * dashboard (SECURITY.md, "Network exposure and remote access").
   */
  allowRemote?: boolean;
  /**
   * URL path of the dashboard as the server receives it, including any prefix
   * under which the middleware is mounted. Default: "/__sqlorbit".
   */
  path?: string;
  /**
   * Client address for the failed-login limiter. Default: the TCP peer address.
   * Behind a reverse proxy, return the address your proxy reports, e.g.
   * Express's `req.ip` with `trust proxy` set to the proxy's addresses. Never
   * read X-Forwarded-For unless only your proxy can set it.
   */
  clientAddress?: (req: IncomingMessage) => string | undefined;
  /**
   * Whether the request arrived over HTTPS (for the cookie `Secure` flag with `cookieSecure:
   * "auto"`). Default: the framework's `req.secure` where it defines one (Express: follows
   * `trust proxy`), else whether the socket is TLS. X-Forwarded-Proto is never read directly.
   * Behind a TLS-terminating proxy without such a setting (plain node:http, Fastify's raw
   * request), set `auth.cookieSecure: true`.
   */
  secure?: (req: IncomingMessage) => boolean;
  /**
   * Route template of a finished request, e.g. "/users/:id". Default: the
   * template Express matched, if any. Use {@link SQLOrbitHttp.setRoute} for
   * other frameworks. Without a template the path is grouped as "/:param" (see SECURITY.md, "Requests").
   */
  route?: (req: IncomingMessage) => string | undefined;
  /** Override the dashboard files (testing). */
  assets?: DashboardAssetSource;
  logger?: SQLOrbitHttpLogger;
}

export interface ListenOptions {
  /** Default: 0 (an ephemeral port). */
  port?: number;
  /**
   * Default: "127.0.0.1". Other than loopback requires `allowRemote: true` in the
   * {@link createSQLOrbitHttp} options, which also lets the server answer non-local clients.
   */
  host?: string;
}

export interface DashboardServer {
  readonly server: Server;
  /** Base URL of the dashboard, e.g. "http://127.0.0.1:41231/__sqlorbit/". */
  readonly url: string;
  /** Stops accepting connections and closes open ones. Idempotent. */
  close(): Promise<void>;
}

type Next = (err?: unknown) => void;

export interface SQLOrbitHttp {
  /** False when the SQLOrbit instance is disabled or closed: then nothing is served or tracked. */
  readonly enabled: boolean;
  /** True when the dashboard is served: SQLOrbit is enabled and not closed, and `dashboard` is not false (M4). */
  readonly dashboard: boolean;
  /** Mount path, e.g. "/__sqlorbit". */
  readonly path: string;
  /**
   * Connect/Express-style middleware: serves the dashboard below `path`, and
   * opens a request scope around the rest of the pipeline for everything else.
   * Register it before your routes.
   */
  middleware(): (req: IncomingMessage, res: ServerResponse, next: Next) => void;
  /** True when the request addresses the dashboard (and the dashboard is served). */
  isDashboardRequest(req: IncomingMessage): boolean;
  /**
   * Serves a dashboard request. Resolves `true` when it responded, `false`
   * when the request is not for the dashboard (or the dashboard is not served), in
   * which case nothing was written. Never rejects.
   */
  handleDashboard(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /**
   * Runs `fn` in a request scope: queries started inside, including in async
   * continuations, are attributed to this request. The request is finished when
   * the response finishes or the connection closes.
   */
  trackRequest<T>(req: IncomingMessage, res: ServerResponse, fn: () => T): T;
  /**
   * Re-enters the scope opened for `req` by {@link trackRequest}. For framework
   * hooks that run outside the original async context (e.g. after body parsing).
   */
  runInRequest<T>(req: IncomingMessage, fn: () => T): T;
  /** Reports the route template matched for `req`, e.g. "/users/:id". */
  setRoute(req: IncomingMessage, template: string): void;
  /**
   * Starts a separate, dashboard-only HTTP server, by default on 127.0.0.1 and
   * an ephemeral port. Resolves `undefined` when SQLOrbit is disabled or the dashboard is not served (`dashboard: false`).
   */
  listen(options?: ListenOptions): Promise<DashboardServer | undefined>;
  /** Closes servers started by {@link listen}. Also called by `sqlOrbit.close()`. */
  close(): Promise<void>;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Default for {@link SQLOrbitHttpOptions.secure}: the framework's own `req.secure` when it defines
 * one (Express computes it from `trust proxy`, so only a trusted proxy's X-Forwarded-Proto counts),
 * else whether the socket is TLS (security assessment SA-06).
 */
function requestIsSecure(req: IncomingMessage): boolean {
  const framework = (req as { secure?: unknown }).secure;
  if (typeof framework === 'boolean') return framework;
  return (req.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
}

function forwardedHttps(req: IncomingMessage): boolean {
  const v = req.headers['x-forwarded-proto'];
  return (Array.isArray(v) ? v.join(',') : (v ?? '')).toLowerCase().includes('https');
}

function queryString(url: string | undefined): string {
  const u = url ?? '';
  const q = u.indexOf('?');
  if (q === -1) return '';
  const h = u.indexOf('#', q);
  return h === -1 ? u.slice(q + 1) : u.slice(q + 1, h);
}

const consoleLogger: SQLOrbitHttpLogger = {
  info: (m) => console.info(`[SQLOrbit] ${m}`),
  warn: (m) => console.warn(`[SQLOrbit] ${m}`),
  error: (m) => console.error(`[SQLOrbit] ${m}`),
};

/** A failing application logger must not turn diagnostics into request or startup failures. */
function safeLogger(logger: SQLOrbitHttpLogger): SQLOrbitHttpLogger {
  const guard = (fn: ((m: string) => void) | undefined) => (message: string) => {
    try {
      fn?.call(logger, message);
    } catch {
      // nothing left to report to
    }
  };
  return { info: guard(logger.info), warn: guard(logger.warn), error: guard(logger.error) };
}

/**
 * Types of the options that requests call (G1 verification finding G1-I5), checked whether or not
 * SQLOrbit is enabled, like `path`: a wrong type fails at startup, not with a 500 per request or,
 * for the logger, by silently dropping SQLOrbit's security warnings.
 */
function validateHttpOptions(options: Partial<SQLOrbitHttpOptions>): void {
  for (const name of ['clientAddress', 'secure', 'route'] as const) assertOptionalFunction(name, options[name]);
  const logger: unknown = options.logger;
  if (logger !== undefined) {
    const l = logger as Partial<Record<'info' | 'warn' | 'error', unknown>> | null;
    if (l === null || typeof l !== 'object' || typeof l.warn !== 'function' || typeof l.error !== 'function' || (l.info !== undefined && typeof l.info !== 'function')) {
      throw new SQLOrbitConfigError('logger must be an object with warn(message) and error(message) functions, and optionally info(message)');
    }
  }
  const assets: unknown = options.assets;
  if (assets !== undefined && (assets === null || typeof assets !== 'object' || typeof (assets as { get?: unknown }).get !== 'function')) {
    throw new SQLOrbitConfigError('assets must be an object with a get(name) function');
  }
  const dashboard: unknown = options.dashboard;
  if (dashboard !== undefined && typeof dashboard !== 'boolean') throw new SQLOrbitConfigError(`dashboard must be true or false (got ${dashboard === null ? 'null' : `a ${typeof dashboard}`})`);
}

/**
 * Framework-independent HTTP integration: request scopes and the protected
 * dashboard over plain `node:http` request/response objects. Works with
 * node:http, Express, Fastify (through `request.raw`/`reply.raw`) and other
 * frameworks built on Node's HTTP server.
 *
 * Creating it validates the configuration (missing or weak authentication
 * throws while SQLOrbit is enabled and the dashboard is served) but starts nothing.
 */
export function createSQLOrbitHttp(lens: SQLOrbit, httpOptions: SQLOrbitHttpOptions = {}): SQLOrbitHttp {
  // Own properties only (SA-05): a polluted Object.prototype supplies no auth, host list or callback.
  const options = ownOptions(httpOptions);
  const auth = ownOptions(options.auth);
  validateHttpOptions(options);
  const logger = safeLogger(options.logger ?? consoleLogger);
  const mount = normalizeMountPath(options.path ?? '/__sqlorbit');
  const contexts = new WeakMap<IncomingMessage, RequestContext>();
  const routes = new WeakMap<IncomingMessage, string>();
  const servers = new Set<DashboardServer>();

  let hostWarned = false;
  let remoteWarned = false;
  let protoWarned = false;
  // M4 (PRD-05): the dashboard is off by default under the production profile, and off whenever `dashboard: false`.
  const serveDashboard = options.dashboard ?? lens.options.profile !== 'production';
  // Fail closed at startup: the handler throws on missing or weak authentication, or invalid allowedHosts.
  // Without the dashboard, none of its state (handler, files, sessions, limiters) is created at all.
  const handler = lens.enabled && serveDashboard
    ? new DashboardHandler(lens, {
        auth,
        assets: options.assets ?? loadDashboardAssets(),
        allowedHosts: options.allowedHosts,
        allowRemote: options.allowRemote,
        onRemoteRejected: (reason) => {
          if (remoteWarned) return;
          remoteWarned = true;
          logger.warn(networkRefusalMessage(reason));
        },
        // Fixed text only: the callback's exception can carry a credential or other data (F-4).
        onAuthorizeError: (err) => logger.error(`auth.authorize threw (${errorKind(err)}); access denied`),
        onHostRejected: (host) => {
          if (hostWarned) return;
          hostWarned = true;
          logger.warn(`dashboard request for host "${host}" refused (403): it is not in allowedHosts. Further refusals are not logged.`);
        },
      })
    : undefined;
  if (handler) {
    logger.warn(
      lens.options.capture === 'restricted'
        ? `SQLOrbit is enabled. Dashboard at ${mount}/ (protected; profile "${lens.options.profile}", capture "restricted": no SQL text or request paths are retained). ` +
            'Review SECURITY.md before exposing it.'
        : `SQLOrbit is enabled. Dashboard at ${mount}/ (protected). It holds normalized SQL of this process in memory; ` +
            'do not enable it in production unless you have reviewed SECURITY.md.',
    );
  } else if (lens.enabled) {
    logger.info?.('SQLOrbit is enabled without a dashboard (dashboard: false or profile "production"): requests are tracked; read diagnostics with sqlOrbit.snapshot() and sqlOrbit.resources().');
  }

  /** Request tracking: whenever SQLOrbit is enabled, with or without the dashboard (M4, PRD-05). */
  const tracking = () => lens.enabled;
  /** The dashboard is served. */
  const active = () => handler !== undefined && lens.enabled;
  const pathOf = (req: IncomingMessage) => requestPathname((req as { originalUrl?: string }).originalUrl ?? req.url);

  const isDashboardRequest = (req: IncomingMessage) => active() && isUnderMount(pathOf(req), mount);

  async function handleDashboard(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!handler || !isDashboardRequest(req)) return false;
    const head = (req.method ?? '').toUpperCase() === 'HEAD';
    try {
      const peerAddress = req.socket?.remoteAddress;
      // Before routing, redirects and reading a login body: network access (SA-02), then Host.
      const remote = handler.rejectNetwork({ peerAddress, headers: req.headers });
      if (remote) {
        writeDashboardResponse(res, remote, head);
        return true;
      }
      const hosts = hostHeaderValues(req.rawHeaders);
      const target = (req as { originalUrl?: string }).originalUrl ?? req.url;
      const refused = handler.rejectHost({ headers: req.headers, hosts, target });
      if (refused) {
        writeDashboardResponse(res, refused, head);
        return true;
      }
      const pathname = pathOf(req);
      const match = matchDashboard(req.method, pathname, mount);
      if (match.kind === 'redirect') {
        writeDashboardResponse(res, plainResponse(308, { Location: match.location }), head);
        return true;
      }
      if (match.kind === 'not-found') {
        writeDashboardResponse(res, plainResponse(404), head);
        return true;
      }
      const secure = options.secure ? options.secure(req) === true : requestIsSecure(req);
      if (!secure && !protoWarned && match.route === 'login-submit' && auth.cookieSecure !== true && forwardedHttps(req)) {
        protoWarned = true;
        logger.warn(
          'a dashboard login arrived with X-Forwarded-Proto: https but was not treated as HTTPS, so the session cookie is sent without Secure. ' +
            'The header is not trusted (Express: set "trust proxy" to your proxy\'s addresses). Behind a TLS-terminating proxy, set auth.cookieSecure: true.',
        );
      }
      const request: DashboardRequest = {
        route: match.route,
        basePath: mount,
        headers: req.headers,
        hosts,
        target,
        body: match.route === 'login-submit' ? await readLoginBody(req) : undefined,
        remoteAddress: options.clientAddress ? options.clientAddress(req) : peerAddress,
        peerAddress,
        secure,
        param: match.param,
        query: match.route === 'login-page' ? Object.fromEntries(new URLSearchParams(queryString(req.url))) : undefined,
        raw: req,
      };
      writeDashboardResponse(res, await handler.handle(request), head);
    } catch (err) {
      // Fixed text only: an internal exception's message can carry diagnostic data (F-4).
      logger.error(`dashboard request failed (${errorKind(err)})`);
      if (!res.headersSent) writeDashboardResponse(res, { ...plainResponse(500), body: '{"error":"internal_error"}' }, head);
      else res.destroy();
    }
    return true;
  }

  function trackRequest<T>(req: IncomingMessage, res: ServerResponse, fn: () => T): T {
    // The dashboard's own traffic is not recorded; without a dashboard nothing below the mount path is the dashboard's.
    if (!tracking() || (handler !== undefined && isUnderMount(pathOf(req), mount))) return fn();
    const existing = contexts.get(req);
    if (existing) return lens.context.run(existing, fn);
    let ctx: RequestContext;
    try {
      ctx = lens.beginRequest(req.method ?? 'GET', (req as { originalUrl?: string }).originalUrl ?? req.url ?? '/');
      contexts.set(req, ctx);
      const finish = () => {
        try {
          const template = routes.get(req) ?? (options.route ? options.route(req) : matchedRoute(req));
          lens.endRequest(ctx, res.statusCode, template);
        } catch {
          // Diagnostics must not affect the response.
        }
      };
      res.once('finish', finish);
      res.once('close', finish); // aborted requests; endRequest is idempotent
    } catch {
      return fn();
    }
    return lens.context.run(ctx, fn);
  }

  function runInRequest<T>(req: IncomingMessage, fn: () => T): T {
    const ctx = contexts.get(req);
    return ctx ? lens.context.run(ctx, fn) : fn();
  }

  function middleware() {
    return (req: IncomingMessage, res: ServerResponse, next: Next): void => {
      if (isDashboardRequest(req)) {
        void handleDashboard(req, res);
        return;
      }
      trackRequest(req, res, next);
    };
  }

  async function listen(listenInput: ListenOptions = {}): Promise<DashboardServer | undefined> {
    const listenOptions = ownOptions(listenInput); // an inherited host never applies (SA-05)
    // One switch for every way the dashboard is served, so a server and the middleware cannot disagree.
    if ((listenOptions as { allowRemote?: unknown }).allowRemote !== undefined) {
      throw new SQLOrbitConfigError('listen(): allowRemote is an option of createSQLOrbitHttp(), not of listen(); it applies to the mounted dashboard and every server alike');
    }
    if (!active()) {
      logger.info?.(lens.enabled && !handler ? 'The dashboard is not served (dashboard: false); no dashboard server is started.' : 'SQLOrbit is disabled; the dashboard server is not started.');
      return undefined;
    }
    const host = listenOptions.host ?? '127.0.0.1';
    if (!LOOPBACK.has(host) && options.allowRemote !== true) {
      throw new SQLOrbitConfigError(`listen(): host "${host}" is not a loopback address; set allowRemote: true in the createSQLOrbitHttp() options to expose the dashboard beyond this machine`);
    }
    const server = createServer((req, res) => {
      void handleDashboard(req, res).then((handled) => {
        if (handled) return;
        const root = pathOf(req) === '/';
        writeDashboardResponse(res, root ? plainResponse(302, { Location: `${mount}/` }) : plainResponse(404), req.method === 'HEAD');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenOptions.port ?? 0, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    const shownHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    let closing: Promise<void> | undefined;
    let unregister = () => undefined as void;
    const dashboard: DashboardServer = {
      server,
      url: `http://${shownHost}:${address.port}${mount}/`,
      close() {
        closing ??= new Promise<void>((resolve) => {
          servers.delete(dashboard);
          unregister();
          server.close(() => resolve());
          server.closeAllConnections();
        });
        return closing;
      },
    };
    servers.add(dashboard);
    unregister = lens.onClose(() => void dashboard.close());
    if (!LOOPBACK.has(host)) {
      logger.warn(
        `SQLOrbit dashboard server is listening on ${host} (allowRemote). Anyone who can reach it can try to log in. ` +
          `It answers only to the host names in allowedHosts (${options.allowedHosts ? options.allowedHosts.length + ' configured' : 'default: loopback only'}).`,
      );
    }
    return dashboard;
  }

  async function close(): Promise<void> {
    await Promise.all([...servers].map((s) => s.close()));
  }

  return {
    get enabled() {
      return tracking();
    },
    get dashboard() {
      return active();
    },
    path: mount,
    middleware,
    isDashboardRequest,
    handleDashboard,
    trackRequest,
    runInRequest,
    setRoute(req, template) {
      if (typeof template === 'string' && template) routes.set(req, template);
    },
    listen,
    close,
  };
}

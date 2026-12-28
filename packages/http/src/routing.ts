import type { IncomingMessage, ServerResponse } from 'node:http';
import { SQLOrbitConfigError, type DashboardResponse, type DashboardRoute } from '@sqlorbit/core';

/** Largest login body read from the request stream. */
export const MAX_LOGIN_BODY_BYTES = 4096;

const MOUNT_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

/**
 * Validates a dashboard mount path and returns it as "/segment[/segment…]"
 * (leading slash, no trailing slash). Only letters, digits, "_" and "-".
 */
export function normalizeMountPath(path: string): string {
  const trimmed = path.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!MOUNT_RE.test(trimmed)) {
    throw new SQLOrbitConfigError(`path must contain only letters, digits, "_", "-" and "/" separators (got "${path}")`);
  }
  return `/${trimmed}`;
}

/**
 * Path part of a request URL. Leading slashes and backslashes are collapsed: a
 * path starting with "//" would turn redirects built from it into
 * protocol-relative URLs pointing at another host.
 */
export function requestPathname(url: string | undefined): string {
  const u = url ?? '/';
  // indexOf and a character loop, not a RegExp: V8 keeps the subject of the last successful match (RegExp.input) reachable until the next
  // match anywhere in the process, and here that subject would be the raw URL with its query string (PRD-07).
  const q = u.indexOf('?');
  const h = u.indexOf('#');
  const end = q === -1 ? (h === -1 ? u.length : h) : h === -1 ? q : Math.min(q, h);
  let start = 0;
  while (start < end && (u.charCodeAt(start) === 0x2f || u.charCodeAt(start) === 0x5c)) start++; // "/" and "\"
  return start === 0 ? u.slice(0, end) : `/${u.slice(start, end)}`;
}

/** True when `pathname` is the mount path itself or below it. */
export function isUnderMount(pathname: string, mount: string): boolean {
  return pathname === mount || pathname.startsWith(`${mount}/`);
}

export type DashboardMatch =
  | { kind: 'route'; route: DashboardRoute; param?: string }
  | { kind: 'redirect'; location: string }
  | { kind: 'not-found' };

/**
 * Maps a request below the mount path to a dashboard route. The same routes
 * as the NestJS controller: GET (and HEAD) for pages, assets and reads; POST
 * for login, logout and reset. Anything else below the mount path is a 404.
 */
export function matchDashboard(method: string | undefined, pathname: string, mount: string): DashboardMatch {
  const m = (method ?? 'GET').toUpperCase();
  const get = m === 'GET' || m === 'HEAD';
  const rest = pathname.slice(mount.length);
  if (rest === '') return get ? { kind: 'redirect', location: `${mount}/` } : { kind: 'not-found' };
  const s = rest.slice(1).split('/');
  const notFound: DashboardMatch = { kind: 'not-found' };
  const route = (r: DashboardRoute, allowed: boolean): DashboardMatch => (allowed ? { kind: 'route', route: r } : notFound);
  const withParam = (r: DashboardRoute, raw: string | undefined): DashboardMatch => {
    if (!get || !raw) return notFound;
    try {
      return { kind: 'route', route: r, param: decodeURIComponent(raw) };
    } catch {
      return notFound;
    }
  };
  if (s.length === 1) {
    if (s[0] === '') return route('index', get);
    if (s[0] === 'login') return get ? route('login-page', true) : route('login-submit', m === 'POST');
    if (s[0] === 'logout') return route('logout', m === 'POST');
    return notFound;
  }
  if (s.length === 2 && s[0] === 'assets') return withParam('asset', s[1]);
  if (s.length === 2 && s[0] === 'api') {
    if (s[1] === 'snapshot') return route('api-snapshot', get);
    if (s[1] === 'reset') return route('api-reset', m === 'POST');
    return notFound;
  }
  if (s.length === 3 && s[0] === 'api' && s[1] === 'fingerprints') return withParam('api-fingerprint', s[2]);
  if (s.length === 3 && s[0] === 'api' && s[1] === 'requests') return withParam('api-request', s[2]);
  return notFound;
}

/**
 * Login form body. Uses `req.body` when a framework has already parsed it;
 * otherwise reads at most {@link MAX_LOGIN_BODY_BYTES} from the stream. A
 * larger body yields `undefined` (treated as a wrong token); the rest is
 * discarded without buffering.
 */
export function readLoginBody(req: IncomingMessage & { body?: unknown }): Promise<unknown> {
  if (req.body !== undefined) return Promise.resolve(req.body);
  if (!req.readable || req.readableEnded) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: unknown) => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += b.length;
      if (size > MAX_LOGIN_BODY_BYTES) {
        finish(undefined);
        req.resume(); // discard the remainder
        return;
      }
      chunks.push(b);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString('utf8'));
    const onError = () => finish(undefined);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onError);
  });
}

/**
 * Writes a {@link DashboardResponse}. For HEAD requests the body is omitted. CORS headers that
 * application middleware set earlier are removed (security assessment SA-03): the dashboard never
 * grants another origin access, whatever the application's CORS policy is.
 */
export function writeDashboardResponse(res: ServerResponse, result: DashboardResponse, head = false): void {
  if (res.headersSent || res.writableEnded) return;
  const body = typeof result.body === 'string' ? Buffer.from(result.body, 'utf8') : result.body;
  for (const name of res.getHeaderNames()) if (name.startsWith('access-control-')) res.removeHeader(name);
  res.statusCode = result.status;
  for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
  if (result.cookies?.length) res.setHeader('Set-Cookie', result.cookies);
  res.setHeader('Content-Length', String(body.length));
  res.end(head ? undefined : body);
}

/** Minimal JSON or redirect response for paths the core handler does not serve. */
export function plainResponse(status: number, extra: Record<string, string> = {}): DashboardResponse {
  const body = status === 404 ? '{"error":"not_found"}' : '';
  return {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      ...extra,
    },
    body,
  };
}

/**
 * Route template matched by Express, e.g. "/api/:org/users/:id": the route's own path, after the
 * template of the router prefixes it is mounted under.
 */
export function matchedRoute(req: object): string | undefined {
  const r = req as { route?: { path?: unknown }; baseUrl?: unknown; app?: unknown };
  if (!r.route || typeof r.route.path !== 'string') return undefined;
  const base = typeof r.baseUrl === 'string' ? r.baseUrl : '';
  return `${base ? mountTemplate(r.app, base) : ''}${r.route.path}`;
}

interface RouterLayer {
  matchers?: unknown;
  handle?: { stack?: unknown };
}
type MountMatch = { path: string; params: Record<string, unknown> } | false;

/**
 * Template of a router prefix (G1-04). `req.baseUrl` is the path the request used, so under
 * `app.use('/:key', router)` it holds the key itself. The mount layers in Express 5's router stack
 * are matched again, without side effects, to tell their literal segments from parameter values: a
 * segment that holds a parameter value becomes `:name` (`:param` if it holds more than one), a
 * literal segment is kept. A RegExp mount, or a router whose layers SQLOrbit does not recognise
 * (other versions or frameworks), cannot be verified: every segment of it becomes `:param`.
 */
function mountTemplate(app: unknown, base: string): string {
  let stack = routerStack(app);
  let rest = base;
  let template = '';
  while (rest && stack) {
    let found: { layer: RouterLayer; match: { path: string; params: Record<string, unknown> }; verifiable: boolean } | undefined;
    for (const layer of stack as RouterLayer[]) {
      if (!layer || !Array.isArray(layer.handle?.stack) || !Array.isArray(layer.matchers)) continue;
      for (const matcher of layer.matchers as unknown[]) {
        if (typeof matcher !== 'function') continue;
        let match: MountMatch = false;
        try {
          match = (matcher as (p: string) => MountMatch)(rest);
        } catch {
          match = false;
        }
        if (match && typeof match.path === 'string' && match.path.length > 0 && rest.startsWith(match.path)) {
          found = { layer, match, verifiable: (matcher as { name?: string }).name === 'match' };
          break;
        }
      }
      if (found) break;
    }
    if (!found) break;
    template += found.verifiable ? segmentTemplate(found.match.path, found.match.params) : redactAll(found.match.path);
    rest = rest.slice(found.match.path.length);
    stack = found.layer.handle?.stack as unknown[];
  }
  return template + redactAll(rest);
}

function routerStack(app: unknown): unknown[] | undefined {
  try {
    const stack = (app as { router?: { stack?: unknown } } | undefined)?.router?.stack;
    return Array.isArray(stack) ? stack : undefined;
  } catch {
    return undefined; // Express 4's app.router getter throws
  }
}

function redactAll(path: string): string {
  return path
    .split('/')
    .filter((s) => s !== '')
    .map(() => '/:param')
    .join('');
}

/** A matched mount path with each segment that holds a parameter value replaced by the parameter's name. */
function segmentTemplate(path: string, params: Record<string, unknown>): string {
  const values: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(params ?? {})) {
    for (const v of Array.isArray(value) ? value : [value]) if (typeof v === 'string' && v !== '') values.push([name, v]);
  }
  return path
    .split('/')
    .filter((s) => s !== '')
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        // keep the raw segment
      }
      const holding = values.filter(([, v]) => decoded.includes(v) || segment.includes(v));
      if (holding.length === 0) return `/${segment}`;
      const exact = holding.find(([, v]) => v === decoded);
      return holding.length === 1 && exact && /^[A-Za-z_$][\w$]{0,30}$/.test(exact[0]) ? `/:${exact[0]}` : '/:param';
    })
    .join('');
}

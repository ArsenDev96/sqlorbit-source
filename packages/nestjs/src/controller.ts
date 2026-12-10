import { isIP } from 'node:net';
import { Controller, Get, Inject, Logger, Param, Post, Req, Res, UseGuards, type CanActivate, type Type } from '@nestjs/common';
import { hostHeaderValues, type DashboardHandler, type DashboardRoute } from '@sqlorbit/core';
import { readLoginBody, requestPathname, writeDashboardResponse } from '@sqlorbit/http';
import type { Request, Response } from 'express';
import { SQLORBIT_HANDLER, SQLORBIT_PATH } from './tokens';

function pathname(req: Request): string {
  return requestPathname(req.originalUrl ?? req.url);
}

/** The path of each dashboard route below the mount, as declared on the controller's handlers. */
const ROUTE_SUFFIX: Record<DashboardRoute, string> = {
  index: '',
  'login-page': 'login',
  'login-submit': 'login',
  logout: 'logout',
  asset: 'assets/:name',
  'api-snapshot': 'api/snapshot',
  'api-fingerprint': 'api/fingerprints/:id',
  'api-request': 'api/requests/:id',
  'api-reset': 'api/reset',
};

const withoutTrailingSlash = (p: string) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);

/** `path` without its final `/<suffix>`, or undefined when it does not end with it. */
function withoutSuffix(path: string, suffix: string): string | undefined {
  if (suffix === '') return path;
  return path.endsWith(`/${suffix}`) ? path.slice(0, -(suffix.length + 1)) : undefined;
}

/** A route-path segment without path-to-regexp syntax (parameter, wildcard, group or escape). */
const LITERAL_SEGMENT = /^[^:*?+!(){}[\]\\]*$/;
/** A route-path segment that is one whole parameter, such as ":tenant". */
const PARAM_SEGMENT = /^:(?:[A-Za-z_$][\w$]*|"(?:[^"\\]|\\.)*")$/;
/**
 * Characters of a path segment that are percent-encoded before it goes into a redirect or the cookie's
 * Path: anything outside RFC 3986 "pchar", plus ";" and "," (";" would end the Path attribute and add
 * attributes such as Domain), and a "%" that does not start an escape.
 */
const UNSAFE_PATH_CHAR = /%(?![0-9A-Fa-f]{2})|[^A-Za-z0-9\-._~!$&'()*+=:@%]/gu;

function encodeUnsafe(segment: string): string {
  return segment.replace(UNSAFE_PATH_CHAR, (c) => {
    try {
      return encodeURIComponent(c);
    } catch {
      return '%EF%BF%BD'; // lone surrogate
    }
  });
}

/**
 * The path the dashboard is served at, for redirects and the session cookie's Path: the request's own
 * path without as many segments as the route's own part has (Nest's global prefix, URI version and
 * RouterModule path, then the mount, as the request used them, with parameter values). The route path
 * Express matched only restores the letter case literal segments were registered in, and only when each
 * of its segments is a literal or one whole parameter; it is a template ("/t/:tenant/__sqlorbit"), never
 * a URL. Must end with the mount; otherwise the mount alone. Not the first "/<mount>" in the path: a
 * prefix such as "__sqlorbit-v2" or one repeating the mount name would then win.
 */
function dashboardBasePath(req: object, mountPath: string, route: DashboardRoute): string {
  const mount = `/${mountPath}`;
  const suffix = ROUTE_SUFFIX[route];
  const r = req as { originalUrl?: string; url?: string; route?: { path?: unknown } };
  const requested = withoutTrailingSlash(requestPathname(r.originalUrl ?? r.url)).split('/');
  const segments = requested.slice(0, requested.length - (suffix === '' ? 0 : suffix.split('/').length));
  const registered = typeof r.route?.path === 'string' ? withoutSuffix(withoutTrailingSlash(r.route.path), suffix) : undefined;
  const template = registered?.split('/').slice(1);
  if (template && template.length < segments.length && template.every((t) => LITERAL_SEGMENT.test(t) || PARAM_SEGMENT.test(t))) {
    // A Nest app mounted below an Express path adds leading segments that are not in the route path.
    const offset = segments.length - template.length;
    const literal = (t: string, i: number) => LITERAL_SEGMENT.test(t) && t.toLowerCase() === segments[offset + i]?.toLowerCase();
    if (template.every((t, i) => literal(t, i) || PARAM_SEGMENT.test(t))) {
      template.forEach((t, i) => {
        if (literal(t, i)) segments[offset + i] = t;
      });
    }
  }
  const base = segments.map(encodeUnsafe).join('/');
  return base.toLowerCase().endsWith(mount.toLowerCase()) ? base : mount;
}

let blanketTrustWarned = false;

/**
 * Addresses that can never be the application's own proxies (IPv4 and IPv6 documentation ranges,
 * RFC 5737 and RFC 3849). A trust setting that accepts one of them trusts more than the proxies in
 * front of the app: a CIDR list covering a whole address family, `true`, or a function that
 * returns true (G1-05).
 */
const NOT_A_PROXY = ['192.0.2.1', '198.51.100.1', '203.0.113.1', '2001:db8::1', '2001:db8:ffff::1'];

/** Whether the trust function accepts `address` at hop `i`; a throwing function counts as accepting (fail closed). */
function accepts(trust: (addr: string, i: number) => boolean, address: string, i: number): boolean {
  try {
    return trust(address, i) === true;
  } catch {
    return true;
  }
}

/**
 * Client address for the failed-login limiter (SEC-01, security assessment SA-07, G1 verification G1-05).
 *
 * `req.ip` follows the app's `trust proxy` setting: Express walks X-Forwarded-For from the right,
 * past every address the setting trusts, and stops at the first one it does not trust, which is
 * the client as the last trusted proxy saw it. That address is used only within a defined trust
 * boundary. The connection's own address is used instead when:
 * - the setting accepts addresses that cannot be proxies (documentation ranges): it trusts a whole
 *   address family or everything, so a client stops the walk where it likes, with a value of the
 *   other family or a value that is not an address;
 * - the chosen value is not an IP address at all;
 * - the walk stopped at an address the setting trusts, i.e. it ran out of entries: the left-most
 *   entry, which the client wrote itself (SA-07).
 *
 * Not detectable: a hop count larger than the real number of proxies, a setting that trusts the
 * client's own network (a client there can write any address the walk then stops at), or an
 * attacker who can connect from a trusted proxy's address. The trusted-proxy boundary is the
 * deployer's: name exactly the proxies in front of the app.
 */
function clientAddress(req: Request): string | undefined {
  const socketAddress = req.socket?.remoteAddress;
  const trust: unknown = req.app?.get?.('trust proxy fn');
  const ip = req.ip;
  // Index of the chosen address in Express's chain [socket, nearest proxy, …, chosen].
  const hops = Array.isArray(req.ips) ? req.ips.length : 0;
  if (ip === undefined || hops === 0 || typeof trust !== 'function') return ip ?? socketAddress;
  const fn = trust as (addr: string, i: number) => boolean;
  const clientChosen = isIP(ip) === 0 || NOT_A_PROXY.some((a) => accepts(fn, a, hops)) || accepts(fn, ip, hops);
  if (!clientChosen) return ip;
  if (!blanketTrustWarned) {
    blanketTrustWarned = true;
    Logger.warn(
      '"trust proxy" lets the client choose the address in X-Forwarded-For that Express reports (it trusts more than your proxies, or the reported value is not an address); the dashboard login limiter uses the connection address instead. ' +
        'Set "trust proxy" to exactly your proxies\' addresses to limit per client.',
      'SQLOrbit',
    );
  }
  return socketAddress;
}

/**
 * Builds the dashboard controller for a given mount path. Every route
 * delegates to the core DashboardHandler, which performs authentication and
 * authorization for UI, assets and API alike.
 */
export function createDashboardController(
  path: string,
  guards: Array<Type<CanActivate> | CanActivate> = [],
  decorators: ClassDecorator[] = [],
): Type<unknown> {
  @Controller(path)
  class SQLOrbitDashboardController {
    constructor(
      @Inject(SQLORBIT_HANDLER) private readonly handler: DashboardHandler,
      @Inject(SQLORBIT_PATH) private readonly mountPath: string,
    ) {}

    @Get()
    index(@Req() req: Request, @Res() res: Response) {
      // Relative asset URLs in index.html require a trailing slash.
      const p = pathname(req);
      if (!p.endsWith('/')) {
        res.status(308).setHeader('Location', `${p}/`);
        res.setHeader('Cache-Control', 'no-store');
        return res.end();
      }
      return this.run('index', req, res);
    }

    @Get('login')
    loginPage(@Req() req: Request, @Res() res: Response) {
      return this.run('login-page', req, res);
    }

    @Post('login')
    login(@Req() req: Request, @Res() res: Response) {
      return this.run('login-submit', req, res);
    }

    @Post('logout')
    logout(@Req() req: Request, @Res() res: Response) {
      return this.run('logout', req, res);
    }

    @Get('assets/:name')
    asset(@Req() req: Request, @Res() res: Response, @Param('name') name: string) {
      return this.run('asset', req, res, name);
    }

    @Get('api/snapshot')
    snapshot(@Req() req: Request, @Res() res: Response) {
      return this.run('api-snapshot', req, res);
    }

    @Get('api/fingerprints/:id')
    fingerprint(@Req() req: Request, @Res() res: Response, @Param('id') id: string) {
      return this.run('api-fingerprint', req, res, id);
    }

    @Get('api/requests/:id')
    request(@Req() req: Request, @Res() res: Response, @Param('id') id: string) {
      return this.run('api-request', req, res, id);
    }

    @Post('api/reset')
    reset(@Req() req: Request, @Res() res: Response) {
      return this.run('api-reset', req, res);
    }

    private async run(route: DashboardRoute, req: Request, res: Response, param?: string): Promise<void> {
      const result = await this.handler.handle({
        route,
        basePath: dashboardBasePath(req, this.mountPath, route),
        headers: req.headers,
        hosts: hostHeaderValues(req.rawHeaders),
        target: req.originalUrl ?? req.url,
        body: route === 'login-submit' ? await readLoginBody(req) : undefined,
        remoteAddress: clientAddress(req),
        peerAddress: req.socket?.remoteAddress,
        secure: req.secure === true,
        param,
        query: route === 'login-page' ? (req.query as Record<string, unknown>) : undefined,
        raw: req,
      });
      writeDashboardResponse(res, result, req.method === 'HEAD');
    }
  }

  if (guards.length) UseGuards(...guards)(SQLOrbitDashboardController);
  for (const decorate of decorators) decorate(SQLOrbitDashboardController);
  return SQLOrbitDashboardController;
}

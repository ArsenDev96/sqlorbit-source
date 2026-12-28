import { Inject, Injectable, type NestMiddleware } from '@nestjs/common';
import { hostHeaderValues, type DashboardHandler, type RequestContext, type SQLOrbit } from '@sqlorbit/core';
import { isUnderMount, matchedRoute, requestPathname, writeDashboardResponse } from '@sqlorbit/http';
import type { NextFunction, Request, Response } from 'express';
import { SQLORBIT, SQLORBIT_HANDLER, SQLORBIT_PATH } from './tokens';

/** Requests that reached the dashboard middleware: the context middleware does not record them. */
const dashboardRequests = new WeakSet<object>();

/**
 * True when `url` addresses the dashboard itself (its own traffic is never recorded): the mount
 * path, or a path below it, at the start of the path or directly after the application's global
 * prefix (`globalPrefix`, as given to `app.setGlobalPrefix()`). An application route that merely
 * contains the mount name elsewhere is not the dashboard (SEC-08). The pathname is taken as
 * `requestPathname()` takes it for the other integrations, and compared case-insensitively like
 * Express's router (security assessment SA-10).
 *
 * Used only to keep dashboard traffic out of the recorded requests. The module itself does not
 * depend on it for paths under a global prefix: requests to the dashboard's routes are marked by
 * {@link SQLOrbitDashboardMiddleware} and requests to any other path below the mount by
 * {@link markDashboardRequest}, both mapped by Nest. Access checks are bound to the dashboard
 * controller's routes ({@link SQLOrbitDashboardMiddleware}).
 */
export function isDashboardUrl(url: string, path: string, globalPrefix = ''): boolean {
  const pathname = requestPathname(url).toLowerCase();
  const mount = `/${path}`.toLowerCase();
  if (isUnderMount(pathname, mount)) return true;
  if (!globalPrefix) return false;
  // Nest joins the prefix and the controller path as addLeadingSlash(stripEndSlash(prefix)) + path.
  const prefix = (globalPrefix.endsWith('/') ? globalPrefix.slice(0, -1) : globalPrefix).toLowerCase();
  return isUnderMount(pathname, `${prefix.startsWith('/') ? '' : '/'}${prefix}${mount}`);
}

/**
 * Network access (SA-02) and Host (SEC4-09) checks for the dashboard. The module binds this
 * middleware to its dashboard controller with `forRoutes(controller)`, so Nest applies it to exactly
 * that controller's routes, with any global prefix and in any letter case, and before every guard
 * (G1-06). Once SQLOrbit is closed it answers 404 before the guards (G1-07). The controller's
 * handler checks all of this again.
 */
@Injectable()
export class SQLOrbitDashboardMiddleware implements NestMiddleware {
  constructor(@Inject(SQLORBIT_HANDLER) private readonly handler: DashboardHandler) {}

  use(req: Request, res: Response, next: NextFunction): void {
    dashboardRequests.add(req);
    const head = req.method === 'HEAD';
    const refused =
      this.handler.rejectClosed() ??
      this.handler.rejectNetwork({ peerAddress: req.socket?.remoteAddress, headers: req.headers }) ??
      this.handler.rejectHost({ headers: req.headers, hosts: hostHeaderValues(req.rawHeaders), target: req.originalUrl ?? req.url });
    if (refused) return writeDashboardResponse(res, refused, head);
    next();
  }
}

/**
 * @internal Marks a request as dashboard traffic, so that the context middleware does not record
 * it, and does nothing else: no response, no check, no routing change. The module binds it to the
 * mount path and every path below it with `forRoutes()`, so Nest maps those paths exactly as it maps
 * the dashboard controller's: with the application's global prefix, its exclusions and URI
 * versioning, and Express's letter-case setting. Unknown paths below the mount (no dashboard route,
 * 404) are covered this way under a global prefix (SEC-08) without injecting Nest's
 * `ApplicationConfig`, whose class token does not match when the application loads a second copy of
 * `@nestjs/core` (for example through a Windows path that differs only in letter case).
 */
export function markDashboardRequest(req: Request, _res: Response, next: NextFunction): void {
  dashboardRequests.add(req);
  next();
}

/**
 * Opens an AsyncLocalStorage request scope around the rest of the Nest
 * pipeline (guards, interceptors, pipes, handler), so that every query issued
 * while handling the request is attributed to it. Dashboard requests are not
 * scoped. Every dependency is injected by a string token (SEC-08).
 *
 * Failure isolation (PRD-13, M5): a failure inside SQLOrbit never reaches the application's request. The request is then
 * simply not tracked: `next` runs exactly once, an exception the application raises from `next` propagates unchanged, and
 * the response's `finish`/`close` listeners never throw (an exception there would be uncaught). Nothing is logged: an
 * exception's message can carry request data, and the same rule holds in `@sqlorbit/http`'s `trackRequest`.
 */
@Injectable()
export class SQLOrbitContextMiddleware implements NestMiddleware {
  constructor(
    @Inject(SQLORBIT) private readonly lens: SQLOrbit,
    @Inject(SQLORBIT_PATH) private readonly path: string,
  ) {}

  use(req: Request, res: Response, next: NextFunction): void {
    let ctx: RequestContext | undefined;
    try {
      ctx = this.begin(req, res);
    } catch {
      ctx = undefined; // diagnostics must not affect the request
    }
    if (ctx === undefined) return next();
    let continued = false;
    const proceed = () => {
      continued = true;
      next();
    };
    try {
      this.lens.context.run(ctx, proceed);
    } catch (err) {
      // After `next` ran, the exception is the application's: it propagates unchanged. Before, it is SQLOrbit's.
      if (continued) throw err;
      next();
    }
  }

  /** Opens the request scope, or returns undefined when the request is not tracked. May throw: `use` isolates it. */
  private begin(req: Request, res: Response): RequestContext | undefined {
    const url = req.originalUrl ?? req.url;
    // An empty path: no dashboard is served (M4, dashboard: false), so no URL is the dashboard's.
    if (!this.lens.enabled || dashboardRequests.has(req) || (this.path !== '' && isDashboardUrl(url, this.path))) return undefined;
    const ctx = this.lens.beginRequest(req.method, url);
    // One listener for both events, run once (M5.1): 'close' follows 'finish' on every completed response, and covers aborted ones.
    // `on` with a flag instead of two `once` wrappers, which allocated per request and ran the route lookup a second time.
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        this.lens.endRequest(ctx, res.statusCode, matchedRoute(req));
      } catch {
        // Diagnostics must not affect the response, and an exception from an event listener would be uncaught.
      }
    };
    res.on('finish', finish);
    res.on('close', finish);
    return ctx;
  }
}

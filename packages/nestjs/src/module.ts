import {
  Inject,
  Logger,
  Optional,
  Module,
  RequestMethod,
  type CanActivate,
  type DynamicModule,
  type MiddlewareConsumer,
  type ModuleMetadata,
  type NestModule,
  type Type,
} from '@nestjs/common';
import { DashboardHandler, errorKind, networkRefusalMessage, ownArray, ownOptions, SQLOrbit, SQLOrbitConfigError, type DashboardAssetSource, type DashboardAuthOptions, type SQLOrbitOptions } from '@sqlorbit/core';
import { loadDashboardAssets } from '@sqlorbit/dashboard';
import { createDashboardController } from './controller';
import { markDashboardRequest, SQLOrbitContextMiddleware, SQLOrbitDashboardMiddleware } from './middleware';
import { SQLORBIT, SQLORBIT_CONTROLLER, SQLORBIT_HANDLER, SQLORBIT_PATH } from './tokens';

export interface SQLOrbitModuleOptions {
  /** Shared instance (also passed to the ORM instrumentation). Created from `options` when omitted. */
  sqlOrbit?: SQLOrbit;
  /** Collector options, used only when `sqlOrbit` is omitted. */
  options?: SQLOrbitOptions;
  /**
   * Serve the dashboard (M4, PRD-05). `false`: request tracking only. No dashboard controller, handler, files,
   * authentication, sessions or limiters are created, `auth` is not required and no route is registered: the module
   * only applies the middleware that opens a request scope for every request. Read the diagnostics with the injected
   * instance's `snapshot()` and `resources()`.
   *
   * Default: true, but false when the SQLOrbit instance uses `profile: "production"`: there the dashboard needs an
   * explicit `dashboard: true`, with every protection below unchanged and the same restricted data as the
   * programmatic API (SECURITY.md).
   */
  dashboard?: boolean;
  /**
   * Dashboard authentication. Required whenever SQLOrbit is enabled and the dashboard is served: provide
   * `token` (a random secret, e.g. from an environment variable) and/or
   * `authorize` (your application's own check). There is no default password. Not used with `dashboard: false`.
   */
  auth?: DashboardAuthOptions;
  /**
   * Host names the dashboard answers to (the Host header, compared exactly, with an optional
   * port), e.g. `["dashboard.example.com"]`. Default: loopback only (`localhost`, `127.0.0.1`,
   * `[::1]`); the application's public host name is not assumed safe and must be listed.
   * Checked before application guards. X-Forwarded-Host is never read.
   */
  allowedHosts?: string[];
  /**
   * Serve the dashboard to clients that are not on this machine (security assessment SA-02).
   * Default: false. Then a dashboard request must come over a connection whose peer address is
   * loopback and carry no proxy forwarding header (Forwarded, Via, X-Forwarded-*, X-Real-IP, CDN
   * client-address headers); others get 403 before the Host check, guards, authentication or the login limiter, whatever
   * `trust proxy` says. Your application still listens where `app.listen()` binds it; only the
   * dashboard refuses. A containerized app and an app behind a reverse proxy need `true`. Host
   * validation, authentication, sessions, CSRF and origin checks and the limiters still apply;
   * restrict who can reach the dashboard (SECURITY.md, "Network exposure and remote access").
   */
  allowRemote?: boolean;
  /** Mount path of the dashboard, relative to any global prefix. Default: "__sqlorbit". */
  path?: string;
  /** Application guards applied to every dashboard route (UI, assets and API). */
  guards?: Array<Type<CanActivate> | CanActivate>;
  /** Class decorators applied to the dashboard controller, e.g. an app's `@Public()` marker for global auth guards. */
  decorators?: ClassDecorator[];
  /** Modules that provide the dependencies of `guards`. */
  imports?: ModuleMetadata['imports'];
  /** Override the static assets (testing). */
  assets?: DashboardAssetSource;
}

const PATH_RE = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

/**
 * The major version of the installed `@nestjs/platform-express` (a peer dependency), from its manifest, or undefined when
 * it cannot be read (for example in a bundle without it).
 */
function platformExpressMajor(): number | undefined {
  try {
    const version: unknown = (require('@nestjs/platform-express/package.json') as { version?: unknown }).version;
    const major = typeof version === 'string' ? Number.parseInt(version, 10) : Number.NaN;
    return Number.isInteger(major) ? major : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @internal Route path for every path below `mount`, in the syntax of the Express version the NestJS platform uses (M5.2). NestJS 11
 * runs Express 5, which needs a named wildcard (`/*path`; Nest rewrites a bare `*` there, with a warning). NestJS 10 runs
 * Express 4, whose bare `*` matches any rest of the path, while `*path` would match only paths that end in "path". Any
 * version other than 10, or none read, gets the NestJS 11 form.
 */
export function belowMountRoute(mount: string, major: number | undefined = platformExpressMajor()): string {
  return major === 10 ? `${mount}/*` : `${mount}/*path`;
}

/**
 * `guards`, `decorators` and `imports` as own, dense copies of the expected kind (G1 verification
 * findings G1-I4, G1-I5), and `assets`. Checked whether or not SQLOrbit is enabled, like `path`: a
 * hole would read an entry through the array's prototype, and a wrong type would otherwise surface
 * as a Nest error, or not at all.
 */
function moduleCollections(options: Partial<SQLOrbitModuleOptions>): {
  guards?: Array<Type<CanActivate> | CanActivate>;
  decorators?: ClassDecorator[];
  imports: NonNullable<ModuleMetadata['imports']>;
} {
  const list = <T>(name: string, value: unknown, valid: (entry: unknown) => boolean, kind: string): T[] | undefined => {
    if (value === undefined) return undefined;
    return ownArray(name, value).map((entry, i) => {
      if (!valid(entry)) throw new SQLOrbitConfigError(`${name}[${i}] must be ${kind}`);
      return entry as T;
    });
  };
  const assets: unknown = options.assets;
  if (assets !== undefined && (assets === null || typeof assets !== 'object' || typeof (assets as { get?: unknown }).get !== 'function')) {
    throw new SQLOrbitConfigError('assets must be an object with a get(name) function');
  }
  const isGuard = (g: unknown) => typeof g === 'function' || (g !== null && typeof g === 'object' && typeof (g as { canActivate?: unknown }).canActivate === 'function');
  return {
    guards: list('guards', options.guards, isGuard, 'a guard class or an object with canActivate()'),
    decorators: list('decorators', options.decorators, (d) => typeof d === 'function', 'a class decorator function'),
    imports: list('imports', options.imports, (m) => m !== null && (typeof m === 'object' || typeof m === 'function'), 'a module, a dynamic module or a forwardRef()') ?? [],
  };
}

@Module({})
export class SQLOrbitModule implements NestModule {
  constructor(
    @Inject(SQLORBIT) private readonly lens: SQLOrbit,
    @Optional() @Inject(SQLORBIT_CONTROLLER) private readonly dashboardController?: Type<unknown>,
    @Optional() @Inject(SQLORBIT_PATH) private readonly mountPath?: string,
  ) {}

  static forRoot(input: SQLOrbitModuleOptions): DynamicModule {
    // Own properties only (SA-05): a polluted Object.prototype supplies no instance options, auth or hosts.
    const moduleOptions = ownOptions(input);
    const logger = new Logger('SQLOrbit');
    const nestLogger = { warn: (m: string) => logger.warn(m), error: (m: string) => logger.error(m) };
    const lens = moduleOptions.sqlOrbit ?? new SQLOrbit(moduleOptions.options, nestLogger);
    lens.setLogger(nestLogger);
    const path: unknown = moduleOptions.path ?? '__sqlorbit';
    if (typeof path !== 'string' || !PATH_RE.test(path)) {
      throw new SQLOrbitConfigError(`path must contain only letters, digits, "_", "-" and "/" separators (got ${typeof path === 'string' ? `"${path}"` : `a ${typeof path}`})`);
    }
    const { guards, decorators, imports } = moduleCollections(moduleOptions);
    const dashboardOption: unknown = moduleOptions.dashboard;
    if (dashboardOption !== undefined && typeof dashboardOption !== 'boolean') {
      throw new SQLOrbitConfigError(`dashboard must be true or false (got ${dashboardOption === null ? 'null' : `a ${typeof dashboardOption}`})`);
    }
    // M4 (PRD-05): off by default under the production profile, and off whenever `dashboard: false`.
    const serveDashboard = dashboardOption ?? lens.options.profile !== 'production';

    if (!lens.enabled) {
      logger.log(`SQLOrbit is disabled (${lens.options.disabledReason ?? 'disabled'}). No routes or hooks are registered.`);
      return {
        module: SQLOrbitModule,
        global: true,
        providers: [
          { provide: SQLORBIT, useValue: lens },
          { provide: SQLORBIT_PATH, useValue: path },
        ],
        exports: [SQLORBIT],
      };
    }

    if (!serveDashboard) {
      // Tracking only: none of the dashboard's state is created, and no path is reserved for it (SQLORBIT_PATH is empty).
      logger.log('SQLOrbit is enabled without a dashboard (dashboard: false or profile "production"): requests are tracked; no routes are registered.');
      return {
        module: SQLOrbitModule,
        global: true,
        providers: [
          { provide: SQLORBIT, useValue: lens },
          { provide: SQLORBIT_PATH, useValue: '' },
          SQLOrbitContextMiddleware,
        ],
        exports: [SQLORBIT],
      };
    }

    // Throws on missing/weak auth configuration or invalid allowedHosts: fail closed at startup.
    let hostWarned = false;
    let remoteWarned = false;
    const handler = new DashboardHandler(lens, {
      auth: ownOptions(moduleOptions.auth),
      assets: moduleOptions.assets ?? loadDashboardAssets(),
      allowedHosts: moduleOptions.allowedHosts,
      allowRemote: moduleOptions.allowRemote,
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
    });
    logger.warn(
      lens.options.capture === 'restricted'
        ? `SQLOrbit is enabled. Dashboard mounted at /${path}/ (protected; profile "${lens.options.profile}", capture "restricted": no SQL text or request paths are retained). ` +
            'Review SECURITY.md before exposing it.'
        : `SQLOrbit is enabled. Dashboard mounted at /${path}/ (protected). It records normalized SQL of this process in memory; ` +
            'do not enable it in production unless you have reviewed SECURITY.md.',
    );
    const controller = createDashboardController(path, guards, decorators);
    return {
      module: SQLOrbitModule,
      global: true,
      imports,
      controllers: [controller],
      providers: [
        { provide: SQLORBIT, useValue: lens },
        { provide: SQLORBIT_HANDLER, useValue: handler },
        { provide: SQLORBIT_PATH, useValue: path },
        { provide: SQLORBIT_CONTROLLER, useValue: controller },
        SQLOrbitDashboardMiddleware,
        SQLOrbitContextMiddleware,
      ],
      exports: [SQLORBIT],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    if (!this.lens.enabled) return;
    if (this.dashboardController) this.configureDashboard(consumer);
    // With or without the dashboard (M4, PRD-05): every request gets a scope.
    consumer.apply(SQLOrbitContextMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }

  private configureDashboard(consumer: MiddlewareConsumer): void {
    if (!this.dashboardController) return;
    // Bound to the dashboard controller, Nest runs the dashboard's network and Host checks for
    // exactly its routes, with the global prefix and in any letter case, before any guard (G1-06).
    consumer.apply(SQLOrbitDashboardMiddleware).forRoutes(this.dashboardController);
    // Paths below the mount that no dashboard route matches are dashboard traffic too and are not
    // recorded (SEC-08). Nest maps these paths with the application's own global prefix, exclusions
    // and versioning, so no ApplicationConfig is injected here. Applied before the context middleware.
    if (this.mountPath) {
      consumer
        .apply(markDashboardRequest)
        .forRoutes({ path: this.mountPath, method: RequestMethod.ALL }, { path: belowMountRoute(this.mountPath), method: RequestMethod.ALL });
    }
  }
}

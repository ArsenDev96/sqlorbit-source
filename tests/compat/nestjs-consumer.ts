// Type-checked (not run) by tests/compat/driver-versions.mjs against the NestJS versions under test:
// the documented @sqlorbit/nestjs usage must compile with lib checking on.
import 'reflect-metadata';
import { Controller, Get, Inject, Injectable, Module, type CanActivate, type ExecutionContext, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createSQLOrbit, type SQLOrbit } from '@sqlorbit/core';
import { SQLORBIT, SQLOrbitContextMiddleware, SQLOrbitModule, matchedRoute, type SQLOrbitModuleOptions } from '@sqlorbit/nestjs';

@Injectable()
class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    return context.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>().headers['x-admin'] === '1';
  }
}

@Controller('items')
class ItemsController {
  constructor(@Inject(SQLORBIT) private readonly sqlOrbit: SQLOrbit) {}

  @Get()
  list(): { enabled: boolean } {
    return { enabled: this.sqlOrbit.enabled };
  }
}

const shared = createSQLOrbit({ slowQueryThresholdMs: 100 });
const options: SQLOrbitModuleOptions = {
  sqlOrbit: shared,
  auth: { token: process.env.SQLORBIT_TOKEN ?? '' },
  allowedHosts: ['localhost:3000'],
  path: '__sqlorbit',
  guards: [AdminGuard],
};

@Module({ imports: [SQLOrbitModule.forRoot(options)], controllers: [ItemsController], providers: [AdminGuard] })
class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(SQLOrbitContextMiddleware).forRoutes('*');
  }
}

export async function main(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.set('trust proxy', 'loopback');
  const route: string | undefined = matchedRoute({} as never);
  void route;
  await app.listen(3000, '127.0.0.1');
  await app.close();
}

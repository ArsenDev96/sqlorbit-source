import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Controller, Get, Injectable, Module, type CanActivate, type INestApplication } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { SQLOrbit } from '@sqlorbit/core';
import { SQLOrbitModule, type SQLOrbitModuleOptions } from '@sqlorbit/nestjs';

/** Shared setup of the G1 verification tests of the NestJS integration (G1-05, G1-06, G1-07). */
export const TOKEN = randomBytes(32).toString('base64url');
const silent = { warn: () => undefined, error: () => undefined };

export const guardCalls = { module: 0, global: 0 };
const moduleGuard: CanActivate = { canActivate: () => (guardCalls.module++, true) };
@Injectable()
class GlobalGuard implements CanActivate {
  canActivate(): boolean {
    guardCalls.global++;
    return true;
  }
}

@Controller()
class AppController {
  @Get('docs/__sqlorbit')
  docs() {
    return 'app docs';
  }

  @Get('notes/sqlorbit')
  notes() {
    return 'app notes';
  }
}

export interface Started {
  app: INestApplication;
  port: number;
  lens: SQLOrbit;
}

export async function start(options: Partial<SQLOrbitModuleOptions>, { prefix, trustProxy }: { prefix?: string; trustProxy?: unknown } = {}): Promise<Started> {
  const lens = new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });
  @Module({
    imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: { token: TOKEN }, guards: [moduleGuard], ...options })],
    controllers: [AppController],
    providers: [{ provide: APP_GUARD, useClass: GlobalGuard }],
  })
  class AppModule {}
  const app = await NestFactory.create(AppModule, { logger: false });
  if (prefix) app.setGlobalPrefix(prefix);
  if (trustProxy !== undefined) app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);
  await app.listen(0, '127.0.0.1');
  return { app, port: app.getHttpServer().address().port, lens };
}

export function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port, path, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    r.on('error', reject);
    r.end();
  });
}


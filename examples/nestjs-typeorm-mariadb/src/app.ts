import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { Inject, Injectable, Module, type INestApplication, type LoggerService, type OnModuleDestroy } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createSQLOrbit, type SQLOrbit, type SQLOrbitOptions } from '@sqlorbit/core';
import { SQLOrbitModule } from '@sqlorbit/nestjs';
import { createSQLOrbitSubscriber } from '@sqlorbit/typeorm';
import { DataSource } from 'typeorm';
import { DATA_SOURCE, DemoController } from './demo.controller';
import { AuditLog, Post, Setting, User } from './entities';

export interface ExampleConfig {
  db: { host: string; port: number; username: string; password: string; database: string };
  /** Dashboard token. Required while SQLOrbit is enabled. */
  sqlOrbitToken?: string;
  sqlOrbit?: SQLOrbitOptions;
  /** Drop and recreate the schema on start (tests). */
  resetSchema?: boolean;
  logger?: LoggerService | false;
}

export interface ExampleApp {
  app: INestApplication;
  sqlOrbit: SQLOrbit;
  dataSource: DataSource;
}

async function seed(ds: DataSource): Promise<void> {
  // Runs at startup, outside any HTTP request: these queries are captured
  // without a request and are excluded from per-request analysis.
  if ((await ds.getRepository(User).count()) > 0) return;
  const hash = (p: string) => createHash('sha256').update(p).digest('hex');
  const names = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi', 'ivan', 'judy'];
  const users = await ds.getRepository(User).save(names.map((n) => ({ email: `${n}@example.test`, name: n, passwordHash: hash(`${n}-password`) })));
  const posts = users.flatMap((u) => [1, 2, 3].map((i) => ({ title: `${u.name} post ${i}`, author: u })));
  await ds.getRepository(Post).save(posts);
  await ds.getRepository(Setting).save([{ name: 'theme', value: 'light' }]);
}

export async function createExampleApp(config: ExampleConfig): Promise<ExampleApp> {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 200, ...config.sqlOrbit });

  const dataSourceProvider = {
    provide: DATA_SOURCE,
    useFactory: async () => {
      const ds = new DataSource({
        type: 'mariadb',
        ...config.db,
        entities: [User, Post, Setting, AuditLog],
        synchronize: true,
        dropSchema: config.resetSchema ?? false,
        // SQLOrbit hooks in through TypeORM's public subscriber API.
        subscribers: [createSQLOrbitSubscriber(sqlOrbit)],
        logging: false,
      });
      await ds.initialize();
      await seed(ds);
      return ds;
    },
  };

  /** Closes the connection pool when the Nest application shuts down. */
  @Injectable()
  class DataSourceLifecycle implements OnModuleDestroy {
    constructor(@Inject(DATA_SOURCE) private readonly ds: DataSource) {}
    async onModuleDestroy() {
      if (this.ds.isInitialized) await this.ds.destroy();
    }
  }

  @Module({
    imports: [
      SQLOrbitModule.forRoot({
        sqlOrbit,
        auth: { token: config.sqlOrbitToken },
      }),
    ],
    controllers: [DemoController],
    providers: [dataSourceProvider, DataSourceLifecycle],
  })
  class AppModule {}

  const app = await NestFactory.create(AppModule, { logger: config.logger === undefined ? undefined : config.logger });
  app.enableShutdownHooks();
  return { app, sqlOrbit, dataSource: app.get<DataSource>(DATA_SOURCE) };
}

import { createExampleApp } from './app';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing environment variable ${name}. Copy .env.example to .env and fill it in (see README).`);
    process.exit(1);
  }
  return value;
}

async function main(): Promise<void> {
  const { app } = await createExampleApp({
    db: {
      host: process.env.DB_HOST ?? '127.0.0.1',
      port: Number(process.env.DB_PORT ?? 3307),
      username: required('DB_USER'),
      password: required('DB_PASSWORD'),
      database: required('DB_NAME'),
    },
    sqlOrbitToken: process.env.SQLORBIT_TOKEN,
    sqlOrbit: { slowQueryThresholdMs: Number(process.env.SQLORBIT_SLOW_MS ?? 200) },
  });
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? '127.0.0.1';
  await app.listen(port, host);
  console.log(`Example app listening on http://${host}:${port}`);
  console.log(`SQLOrbit dashboard (if enabled): http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/__sqlorbit/`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

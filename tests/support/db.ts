import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';

export interface TestDb {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
}

/** Database settings provided by tests/support/run-with-mariadb.mjs, or undefined when not running under it. */
export function testDb(): TestDb | undefined {
  const e = process.env;
  if (!e.SO_TEST_DB_HOST || !e.SO_TEST_DB_USER || !e.SO_TEST_DB_PASSWORD || !e.SO_TEST_DB_NAME) return undefined;
  return { host: e.SO_TEST_DB_HOST, port: Number(e.SO_TEST_DB_PORT ?? 3306), username: e.SO_TEST_DB_USER, password: e.SO_TEST_DB_PASSWORD, database: e.SO_TEST_DB_NAME };
}

export const SKIP_REASON = 'no database: run via "npm run test:integration" (starts a disposable MariaDB container)';

/** The server family behind SO_TEST_DB_*: the integration suite runs on MariaDB (`npm run test:integration`) and MySQL 8 (`npm run test:integration:mysql`). */
export type ServerFamily = 'mariadb' | 'mysql';

export interface ServerInfo {
  family: ServerFamily;
  /** `SELECT VERSION()`, for example `11.4.13-MariaDB-ubu2404` or `8.4.8`. */
  version: string;
}

/** Reads the family from the server itself, never from configuration: a test that relies on one family's grammar must know which one ran it. */
export function serverInfoOf(version: string): ServerInfo {
  return { family: /mariadb/i.test(version) ? 'mariadb' : 'mysql', version };
}

/** Asks the server SO_TEST_DB_* names for its version, on a connection of its own that it closes. */
export async function detectServer(db: TestDb): Promise<ServerInfo> {
  const c =await mysql.createConnection({ host: db.host, port: db.port, user: db.username, password: db.password, database: db.database });
  try {
    const [rows] = await c.query('SELECT VERSION() AS v');
    return serverInfoOf(String((rows as Array<{ v: unknown }>)[0]?.v));
  } finally {
    await c.end();
  }
}

/**
 * Skip reasons for tests that need one family's grammar or variables. Each test skipped with one of these has a counterpart that runs on the
 * other family and checks the same property there; tests/ci/db-coverage.json registers each reason for the files and profiles it may appear in
 * (MariaDB-only reasons in `integration-mysql` only, MySQL-only reasons in `integration` only), so a skip on the wrong server fails the gate.
 */
export const FAMILY_SKIP = {
  mariadbVariable: 'MariaDB only: system variable default_master_connection; MySQL runs the session_track_system_variables tests',
  mariadbTableOptions: 'MariaDB only: sql_mode IGNORE_BAD_TABLE_OPTIONS; MySQL runs the SECONDARY_ENGINE tests',
  mariadbGrammar: (construct: 'executable comment M!' | 'CREATE OR REPLACE PROCEDURE' | 'SET STATEMENT FOR' | 'BEGIN NOT ATOMIC') => `MariaDB only grammar: ${construct}`,
  mysqlVariable: 'MySQL only: system variable session_track_system_variables; MariaDB runs the default_master_connection tests',
  mysqlTableOption: 'MySQL only: table option SECONDARY_ENGINE; MariaDB runs the IGNORE_BAD_TABLE_OPTIONS tests',
  /** Not a grammar difference: MySQL ends a killed SLEEP without an error, so there is nothing to record (pinned by the Knex cancellation tests). */
  mysqlSleepNoError: 'MariaDB and PostgreSQL only: MySQL ends a killed SLEEP without an error; the row-lock cancellation test runs on MySQL',
} as const;

export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

export const silentLogger = { warn: () => undefined, error: () => undefined };

export interface TestPg {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

/** PostgreSQL settings provided by tests/support/run-with-databases.mjs, or undefined when not running under it. */
export function testPg(): TestPg | undefined {
  const e = process.env;
  if (!e.SO_TEST_PG_HOST || !e.SO_TEST_PG_USER || !e.SO_TEST_PG_PASSWORD || !e.SO_TEST_PG_NAME) return undefined;
  return { host: e.SO_TEST_PG_HOST, port: Number(e.SO_TEST_PG_PORT ?? 5432), user: e.SO_TEST_PG_USER, password: e.SO_TEST_PG_PASSWORD, database: e.SO_TEST_PG_NAME };
}

export const PG_SKIP_REASON = 'no PostgreSQL: run via "npm run test:integration" (starts disposable MariaDB and PostgreSQL containers)';

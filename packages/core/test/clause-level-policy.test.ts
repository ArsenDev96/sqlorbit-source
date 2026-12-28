import { describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { SQLOrbit, fingerprintOf, normalizeSql } from '../src';
import { compileAllRules } from '../src/sql/clause-grammar';
import { MAX_TOKENS } from '../src/sql/normalize';
import * as clauseGrammar from '../src/sql/clause-grammar';
import * as statementPolicy from '../src/sql/statement-policy';
import { silentLogger } from './helpers';

/**
 * SRC-01, findings N-1 to N-7 of the review of an earlier development commit. Each of these forms was accepted by a real server that then held the word as a value
 * (probe scripts in the internal verification records, not published), and each kept it before the fix. A recognized prefix authorizes nothing after it now: all of
 * the statement matches a form, or none of it is kept.
 */
const W = statementPolicy.STATEMENT_WITHHELD_NOTE;
const C = 'zqcanary';
const my = (s: string) => normalizeSql(s, { dialect: 'mysql' });
const pg = (s: string) => normalizeSql(s, { dialect: 'postgres' });
const lite = (s: string) => normalizeSql(s, { dialect: 'sqlite' });
const noCanary = (sql: string, out: string) => assert.ok(!out.toLowerCase().includes(C), `${sql} -> ${out}`);

const LENS = () => new SQLOrbit({ enabled: true, slowQueryThresholdMs: 100 }, silentLogger, { NODE_ENV: 'test' });

describe('N-1: the head of a statement can stand in an executable comment', () => {
  const HEADS = ['/*!CREATE*/', '/*!CREATE OR REPLACE*/', '/*!50000 CREATE*/', '/*!50000CREATE*/', '/*M!CREATE*/', '/*M!100100 CREATE*/', '/*!999999 CREATE*/', '/*! CREATE */', '/*!CREATE TEMPORARY*/', '/* plain */ /*!CREATE*/', '/*!CREATE*/ /* plain */', '/*!CREATE*//*!TEMPORARY*/'];
  for (const head of HEADS) {
    it(`${head} TABLE …`, () => {
      for (const rest of [`TABLE a1 (a INT) SECONDARY_ENGINE = ${C}`, `TABLE a1 (a INT) myopt = ${C}`, `TABLE a1 (a INT myopt = ${C})`, `TABLE a1 (a INT, KEY (a) myopt = ${C})`, `TABLE a1 (a INT) myopt /*!=*/ ${C}`, `TABLE a1 (a INT) SECONDARY_ENGINE ${C}`]) {
        const sql = `${head} ${rest}`;
        const r = my(sql);
        noCanary(sql, r.sql);
        assert.equal(r.classification, 'withheld', sql);
        assert.equal(r.statementType, 'OTHER', 'no word the server may read as something else names the type');
      }
    });
  }

  it('ALTER and CREATE OR, whose visible word is itself a recognized head', () => {
    for (const sql of [`/*!ALTER*/ TABLE a0 SECONDARY_ENGINE = ${C}`, `/*!ALTER*/ TABLE a0 ADD COLUMN b INT myopt = ${C}`, `/*!CREATE OR*/ REPLACE TABLE a1 (a INT) myopt = ${C}`, `/*!ALTER ONLINE*/ TABLE a0 myopt = ${C}`]) {
      assert.equal(my(sql).sql.includes(C), false, sql);
      assert.equal(my(sql).classification, 'withheld', sql);
    }
  });

  it('what the documents say is withheld stays withheld behind a hidden head', () => {
    for (const sql of [`/*!CREATE OR*/ REPLACE USER ${C} IDENTIFIED BY 'x'`, `/*!CREATE OR*/ REPLACE ROLE ${C}`, `/*!CREATE OR*/ REPLACE PROCEDURE ${C}() SELECT 1`, `/*!CREATE OR*/ REPLACE FUNCTION ${C}() RETURNS INT RETURN 1`, `/*!CREATE OR*/ REPLACE EVENT ${C} ON SCHEDULE EVERY 1 DAY DO SELECT 1`, `/*!CREATE OR*/ REPLACE TRIGGER ${C} BEFORE INSERT ON a0 FOR EACH ROW SET @x = 1`, `/*!CREATE OR*/ REPLACE VIEW v1 AS SELECT 1 AS ${C}`, `/*!GRANT*/ SELECT ON a0 TO ${C}`, `/*!REVOKE*/ SELECT ON a0 FROM ${C}`]) {
      assert.equal(my(sql).sql, W, sql);
    }
  });

  it('a statement hidden whole is a label, not a blank row', () => {
    for (const sql of [`/*!DROP TABLE IF EXISTS a1*/`, `/*!SET @a = 1*/`, `/*!CREATE TABLE a1 (a INT) SECONDARY_ENGINE ${C}*/`, `/*M!SET GLOBAL init_connect = ${C}*/`, `/*!40101 SET @saved_cs_client = @@character_set_client */`]) {
      const r = my(sql);
      assert.equal(r.sql, W, sql);
      assert.equal(r.classification, 'withheld');
      assert.equal(r.fingerprint, fingerprintOf(W));
    }
    assert.notEqual(my('/* plain */').classification, 'withheld', 'a comment that runs nothing is not a withheld statement');
  });

  it('a comment splitting a word or a clause', () => {
    for (const sql of [`CRE/*!x*/ATE TABLE a1 (a INT) myopt = ${C}`, `/*!CRE*/ATE TABLE a1 (a INT) myopt = ${C}`, `CREATE/*!x*/TABLE a1 (a INT) myopt = ${C}`, `CREATE TABLE a1 /*!(a INT)*/ myopt = ${C}`, `CREATE TABLE a1 (a /*!INT*/) myopt = ${C}`, `CREATE TABLE a1 (a INT) /*!SECONDARY_ENGINE*/ ${C}`, `CREATE TABLE a1 (a INT) /*!COMMENT*/ ${C}`, `ALTER TABLE a0 /*!ADD COLUMN b INT,*/ ${C} = 1`]) {
      noCanary(sql, my(sql).sql);
    }
  });

  it('a ";" in one may end the statement, whatever stands around it', () => {
    for (const sql of [`SELECT 1 /*!; SET GLOBAL init_connect = */ ${C}`, `SELECT 1 /*!;*/`, `UPDATE t SET a = 1 /*!; SET x =*/ ${C}`, `/*!;*/ SELECT 1`, `CREATE TABLE a (b INT) /*!;*/`]) {
      noCanary(sql, my(sql).sql);
      assert.equal(my(sql).classification, 'withheld', sql);
    }
  });

  it('several statements: each answers for itself, up to the first withheld', () => {
    assert.equal(my(`SELECT 1; /*!CREATE*/ TABLE a1 (a INT) SECONDARY_ENGINE = ${C}`).sql, `SELECT ?; ${W}`);
    assert.equal(my(`/*!CREATE*/ TABLE a1 (a INT) SECONDARY_ENGINE = ${C}; SELECT 1`).sql, W);
    assert.equal(my(`SELECT 1; /*!SET @a = 1*/; SELECT 2`).sql, `SELECT ?; ${W}`);
  });

  it('nested structures in a comment are read as hazards, whatever they hold', () => {
    for (const sql of [`/*!CREATE /* x */ */ TABLE a1 (a INT) myopt = ${C}`, `/*!CREATE '*/ TABLE a1 (a INT) myopt = ${C}`, `/*!CREATE -- */ TABLE a1 (a INT) myopt = ${C}`, `/*!CREATE # */ TABLE a1 (a INT) myopt = ${C}`, `/*!CREATE */ /*!TABLE*/ a1 (a INT) /*!myopt*/ = ${C}`]) {
      const r = my(sql);
      noCanary(sql, r.sql);
      assert.equal(r.classification, 'withheld', sql);
    }
  });

  it('what a comment cannot change stays readable', () => {
    assert.equal(my('SELECT /*!40001 SQL_NO_CACHE */ a FROM t').sql, 'SELECT a FROM t');
    assert.equal(my('SELECT /*!STRAIGHT_JOIN*/ a FROM t').sql, 'SELECT a FROM t');
    assert.equal(my('INSERT /*!IGNORE*/ INTO t (a) VALUES (1)').sql, 'INSERT INTO t (a) VALUES (?)');
    assert.equal(my('UPDATE /*!LOW_PRIORITY*/ t SET a = 1').sql, 'UPDATE t SET a = ?');
    assert.equal(my('CREATE /*!TEMPORARY*/ TABLE t (a INT)').sql, 'CREATE TABLE t (a INT)');
    assert.equal(my('DROP /*!TEMPORARY*/ TABLE t').sql, 'DROP TABLE t');
    assert.equal(my('CREATE TABLE `t` (`a` int) ENGINE=InnoDB /*!50100 PARTITION BY HASH (a) PARTITIONS 4 */').sql, 'CREATE TABLE `t` (`a` int) ENGINE = InnoDB');
    assert.equal(my('SELECT /*+ MAX_EXECUTION_TIME(10) */ a FROM t').sql, 'SELECT a FROM t');
    assert.equal(my('SELECT a FROM t /*!FOR UPDATE*/').sql, 'SELECT a FROM t', 'after the last visible token, it can change nothing that was read');
  });

  it('other dialects read no executable comment: there it is a comment', () => {
    assert.equal(pg('/*!CREATE*/ SELECT 1').sql, 'SELECT ?');
    assert.equal(lite('/*!CREATE*/ SELECT 1').sql, 'SELECT ?');
    noCanary('pg', pg(`/*!CREATE*/ TABLE a1 (a INT) WITH (x = ${C})`).sql);
  });
});

describe('N-2: no word ends the reading of a statement early', () => {
  it('a name after a dot, a generated column or a rename opens no query', () => {
    for (const opt of [`myopt = ${C}`, `SECONDARY_ENGINE = ${C}`, `ENGINE = ${C}`]) {
      for (const sql of [
        `CREATE TABLE atk.select (a INT) ${opt}`, `CREATE TABLE atk.as (a INT) ${opt}`, `CREATE TABLE atk.where (a INT) ${opt}`,
        `ALTER TABLE a0 ADD COLUMN b INT AS (a + 1) VIRTUAL, ${opt}`, `ALTER TABLE a0 ADD COLUMN b INT GENERATED ALWAYS AS (a + 1) VIRTUAL ${opt}`, `ALTER TABLE a0 MODIFY b INT AS (1), ${opt}`, `ALTER TABLE a0 RENAME AS a2, ${opt}`,
        `CREATE INDEX i1 ON atk.select (a) ${opt}`, `SET STATEMENT sql_notes = 1 FOR CREATE TABLE atk.select (a INT) ${opt}`,
      ]) {
        noCanary(sql, my(sql).sql);
        assert.equal(my(sql).classification, 'withheld', sql);
      }
    }
  });

  it('PostgreSQL parameters after such a word are still read', () => {
    assert.equal(pg(`ALTER TABLE p0 ADD COLUMN b int GENERATED ALWAYS AS (1) STORED, SET (fillfactor = ${C})`).sql, 'ALTER TABLE p0 ADD COLUMN b int GENERATED ALWAYS AS (?) STORED, SET (fillfactor = ?)');
    assert.equal(pg(`CREATE TABLE atk.as (a int) WITH (fillfactor = ${C})`).sql, 'CREATE TABLE atk.AS (a int) WITH (fillfactor = ?)');
    assert.equal(pg(`CREATE VIEW atk.as WITH (check_option = ${C}) AS SELECT 1`).sql, 'CREATE VIEW atk.AS WITH (check_option = ?) AS SELECT ?');
    assert.equal(pg(`CREATE INDEX i1 ON atk.where (a) WITH (fillfactor = ${C})`).sql, 'CREATE INDEX i1 ON atk.WHERE (a) WITH (fillfactor = ?)');
  });
});

describe('N-3: an option nobody listed keeps nothing', () => {
  const UNLISTED = ['SECONDARY_ENGINE', 'TABLESPACE', 'myopt', 'x', 'my_option', 'future_option_2030', 'PASSWORD_REUSE', 'ENGINE_ATTRIBUTEX', 'TABLE_TYPE', 'FILE_NAME'];

  it('with or without "=", as a table, column or index option, on either statement', () => {
    for (const o of UNLISTED) for (const glue of [' ', ' = ', ' := ']) {
      for (const sql of [`CREATE TABLE a1 (a INT) ${o}${glue}${C}`, `CREATE TABLE a1 (a INT ${o}${glue}${C})`, `CREATE TABLE a1 (a INT, KEY (a) ${o}${glue}${C})`, `CREATE INDEX i ON a0 (a) ${o}${glue}${C}`, `ALTER TABLE a0 ${o}${glue}${C}`, `ALTER TABLE a0 ADD b INT ${o}${glue}${C}`, `CREATE SEQUENCE s ${o}${glue}${C}`]) {
        const r = my(sql);
        noCanary(sql, r.sql);
        assert.equal(r.classification, 'withheld', sql);
      }
    }
  });

  it('a listed option takes only what its form takes', () => {
    for (const sql of [`CREATE TABLE a1 (a INT) ENGINE ${C}`, `CREATE TABLE a1 (a INT) ENGINE = ${C}`, `CREATE TABLE a1 (a INT) CHARSET ${C}`, `CREATE TABLE a1 (a INT) COLLATE ${C}`, `CREATE TABLE a1 (a INT) COLLATE utf8mb4_${C}`, `CREATE TABLE a1 (a INT) ROW_FORMAT = ${C}`, `CREATE TABLE a1 (a INT) COMMENT ${C}`, `CREATE TABLE a1 (a INT) COMMENT = ${C}`, `CREATE TABLE a1 (a INT) AUTO_INCREMENT = ${C}`, `CREATE TABLE a1 (a INT) PASSWORD ${C}`, `CREATE TABLE a1 (a INT) CONNECTION = ${C}`, `CREATE TABLE a1 (a INT) DATA DIRECTORY = ${C}`, `CREATE TABLE a1 (a INT) UNION = (${C})`, `CREATE TABLE a1 (a INT) UNION (${C})`, `CREATE TABLE a1 (a INT DEFAULT ${C})`, `CREATE TABLE a1 (a INT COMMENT ${C})`, `CREATE TABLE a1 (a ${C})`, `ALTER TABLE a0 ALGORITHM = ${C}`, `ALTER TABLE a0 LOCK = ${C}`, `ALTER TABLE a0 ALTER a SET DEFAULT ${C}`]) {
      const r = my(sql);
      noCanary(sql, r.sql);
      assert.equal(r.classification, 'withheld', sql);
    }
  });

  it('deeper than the option rule read: partitions, subpartitions', () => {
    for (const sql of [
      `CREATE TABLE a1 (a INT) PARTITION BY RANGE (a) SUBPARTITION BY HASH (a) (PARTITION p0 VALUES LESS THAN MAXVALUE (SUBPARTITION s0 TABLESPACE = ${C}))`,
      `CREATE TABLE a1 (a INT) PARTITION BY RANGE (a) SUBPARTITION BY HASH (a) (PARTITION p0 VALUES LESS THAN MAXVALUE (SUBPARTITION s0 ENGINE = ${C}))`,
      `CREATE TABLE a1 (a INT) PARTITION BY HASH (a) (PARTITION p0 TABLESPACE ${C})`,
      `CREATE TABLE a1 (a INT) PARTITION BY HASH (a) (PARTITION p0 ENGINE = ${C})`,
    ]) {
      noCanary(sql, my(sql).sql);
      assert.equal(my(sql).classification, 'withheld', sql);
    }
  });

  it('first-word forms: anything after their form is withheld', () => {
    for (const sql of [`USE a ${C}`, `TRUNCATE t ${C}`, `RENAME TABLE a TO b ${C}`, `RENAME USER a TO ${C}`, `LOCK TABLES t READ ${C}`, `UNLOCK TABLES ${C}`, `CHECK TABLE t ${C}`, `OPTIMIZE TABLE t ${C}`, `REPAIR TABLE t ${C}`, `ANALYZE TABLE t PERSISTENT FOR COLUMNS (${C})`, `ANALYZE TABLE t UPDATE HISTOGRAM ON a USING DATA ${C}`, `SHOW ${C}`, `SHOW GRANTS FOR ${C}`, `SHOW CREATE USER ${C}`, `DESCRIBE t ${C}`, `DESC t ${C}`, `EXPLAIN t ${C}`, `CALL p() ${C}`, `DEALLOCATE PREPARE s ${C}`, `PREPARE s FROM ${C}`, `DROP TABLE t ${C}`, `DROP USER ${C}`, `EXPLAIN FORMAT = ${C} SELECT 1`, `EXPLAIN FOR CONNECTION ${C}`, `EXPLAIN CREATE TABLE t (a INT)`, `TABLE t ${C}`]) {
      noCanary(sql, my(sql).sql);
      assert.equal(my(sql).classification, 'withheld', sql);
    }
    for (const sql of [`SHOW ${C} a`, `RESET ${C} x`, `LISTEN a ${C}`, `NOTIFY a, ${C}`, `CHECKPOINT ${C}`, `CLOSE a ${C}`, `DISCARD ${C}`, `VACUUM t ${C}`, `TRUNCATE t ${C}`, `COMMENT ON TABLE t IS ${C}`, `DROP TABLE t ${C}`, `DO ${C}`, `EXPLAIN (FORMAT JSON) SET a.b = ${C}`, `ALTER TYPE t ADD VALUE ${C}`, `CREATE TABLE t (a int) ${C}`, `CREATE TABLE t (a int DEFAULT ${C})`, `CREATE TABLE t (a int DEFAULT "${C}")`, `ALTER TABLE t ALTER a SET DEFAULT ${C}`, `ALTER TABLE t ${C} a`, `CREATE TYPE t AS ENUM (${C})`, `CREATE TYPE t AS (a int, ${C} int)`]) {
      noCanary(sql, pg(sql).sql);
      assert.equal(pg(sql).classification, 'withheld', sql);
    }
    for (const sql of [`CREATE TABLE s1 (a ${C})`, `CREATE TABLE s1 (a word ${C} word)`, `CREATE TABLE s1 (a [${C}])`, `CREATE TABLE s1 (a "${C}")`, `ALTER TABLE s0 ADD COLUMN b ${C}`, `CREATE TEMP TABLE s1 (a ${C})`, `EXPLAIN CREATE TABLE s1 (a ${C})`, `DROP TABLE t ${C}`, `ANALYZE t ${C}`, `REINDEX t ${C}`, `CREATE TABLE t (a) ${C}`]) {
      noCanary(sql, lite(sql).sql);
      assert.equal(lite(sql).classification, 'withheld', sql);
    }
  });

  it('survives token soup: from a fixed seed, after any recognized prefix, an unknown word never stays', () => {
    let seed = 20261105;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % n;
    };
    const SOUP = ['=', ':=', ',', '(', ')', '.', ';', 'AS', 'SELECT', 'WHERE', 'ON', 'SET', 'DEFAULT', 'COMMENT', 'ENGINE', 'WITH', 'USING', 'FOR', 'TO', 'NOT', 'NULL', 'KEY', 'INDEX', '1', "'x'", '"y"', '`z`', '@v'];
    const PREFIX: Array<[(s: string) => { sql: string; classification: string }, string]> = [[my, 'CREATE TABLE t (a INT)'], [my, 'ALTER TABLE t'], [my, 'ALTER TABLE t ADD COLUMN b INT'], [my, 'CREATE INDEX i ON t (a)'], [my, 'SHOW TABLES'], [my, 'TRUNCATE t'], [my, 'USE d'], [pg, 'CREATE TABLE t (a int)'], [pg, 'ALTER TABLE t'], [pg, 'CREATE INDEX i ON t (a)'], [pg, 'SHOW a'], [pg, 'VACUUM t'], [lite, 'CREATE TABLE t (a)'], [lite, 'ALTER TABLE t'], [lite, 'CREATE INDEX i ON t (a)']];
    let kept = 0;
    for (let round = 0; round < 40_000; round++) {
      const [fn, prefix] = PREFIX[next(PREFIX.length)]!;
      const parts: string[] = [];
      for (let k = next(5); k > 0; k--) parts.push(SOUP[next(SOUP.length)]!);
      parts.splice(next(parts.length + 1), 0, C);
      const sql = `${prefix} ${parts.join(' ')}`;
      const out = fn(sql);
      if (out.sql.includes(C)) {
        kept++;
        // A kept word stands where the form takes a name. Each such form is one a name is written in, or a statement after a ";" or in a query.
        assert.ok(/\b(AS|TO|ON|KEY|INDEX|USING|SELECT|WHERE|FOR)\b|[.;,(]/i.test(sql), sql);
      }
    }
    assert.ok(kept < 40_000 / 2, `most soup is withheld: kept ${kept}`);
  });
});

describe('realistic statements keep their exact structure', () => {
  const REALISTIC: Array<[(s: string) => { sql: string; classification: string }, string, string?]> = [
    // Prisma, TypeORM, Sequelize, Knex, MikroORM, Drizzle: MariaDB and MySQL.
    [my, 'CREATE TABLE `users` (`id` INTEGER NOT NULL AUTO_INCREMENT, `email` VARCHAR(191) NOT NULL, `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), UNIQUE INDEX `users_email_key`(`email`), PRIMARY KEY (`id`)) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci', 'CREATE TABLE `users` (`id` INTEGER NOT ? AUTO_INCREMENT, `email` VARCHAR(191) NOT ?, `createdAt` DATETIME(3) NOT ? DEFAULT CURRENT_TIMESTAMP(3), UNIQUE INDEX `users_email_key`(`email`), PRIMARY KEY (`id`)) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'],
    [my, 'CREATE TABLE IF NOT EXISTS `t` (`id` int NOT NULL AUTO_INCREMENT PRIMARY KEY, `n` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL COMMENT \'x\', `d` decimal(10,2) unsigned NOT NULL DEFAULT \'0.00\', `s` enum(\'a\',\'b\') NOT NULL, `u` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, KEY `i` (`n`(10)), FULLTEXT KEY `f` (`n`), CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `p` (`id`) ON DELETE CASCADE ON UPDATE NO ACTION) ENGINE=InnoDB AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci ROW_FORMAT=DYNAMIC COMMENT=\'x\'', 'CREATE TABLE IF NOT EXISTS `t` ?'],
    [my, 'ALTER TABLE `posts` ADD CONSTRAINT `f` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE'],
    [my, 'ALTER TABLE t ADD COLUMN b INT GENERATED ALWAYS AS (a + 1) VIRTUAL'],
    [my, 'ALTER TABLE t MODIFY b INT NOT NULL, ALGORITHM=INPLACE, LOCK=NONE', 'ALTER TABLE t MODIFY b INT NOT ?, ALGORITHM=INPLACE, LOCK=NONE'],
    [my, 'ALTER TABLE t CHANGE a b VARCHAR(10) NULL AFTER c', 'ALTER TABLE t CHANGE a b VARCHAR(10) ? AFTER c'], // SC-1: an unquoted NULL is always a value
    [my, 'ALTER TABLE t DROP COLUMN a, DROP INDEX i, DROP FOREIGN KEY f, DROP PRIMARY KEY'],
    [my, 'ALTER TABLE t ADD UNIQUE INDEX u (a, b), ADD INDEX i (c), ADD FULLTEXT INDEX f (d)'],
    [my, 'ALTER TABLE t RENAME COLUMN a TO b'],
    [my, 'ALTER TABLE t RENAME INDEX a TO b'],
    [my, 'ALTER TABLE t RENAME TO u'],
    [my, 'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'],
    [my, 'ALTER TABLE t ALTER a SET DEFAULT 1'],
    [my, 'ALTER TABLE t ENGINE=InnoDB'],
    [my, 'ALTER TABLE t DISABLE KEYS'],
    [my, 'CREATE UNIQUE INDEX `u` ON `users`(`email`)'],
    [my, 'CREATE INDEX i ON t (a) USING BTREE COMMENT \'x\' ALGORITHM = INPLACE LOCK = NONE'],
    [my, 'DROP INDEX i ON t'],
    [my, 'DROP TABLE IF EXISTS `a`, `b`', 'DROP TABLE IF EXISTS `a` ?'],
    [my, 'DROP DATABASE IF EXISTS d'],
    [my, 'DROP PROCEDURE IF EXISTS p'],
    [my, 'CREATE TABLE t LIKE u'],
    [my, 'CREATE TABLE t AS SELECT a FROM u'],
    [my, 'CREATE TABLE t SELECT a FROM u'],
    [my, 'CREATE OR REPLACE VIEW v AS SELECT a FROM t'],
    [my, 'CREATE TEMPORARY TABLE t (a INT)'],
    [my, 'CREATE SEQUENCE s START WITH 1 INCREMENT BY 1 NOCACHE'],
    [my, 'TRUNCATE TABLE t'],
    [my, 'RENAME TABLE a TO b, c TO d'],
    [my, 'LOCK TABLES `t` WRITE, u READ'],
    [my, 'UNLOCK TABLES'],
    [my, 'USE app'],
    [my, 'SHOW TABLES'],
    [my, 'SHOW FULL COLUMNS FROM `t`'],
    [my, 'SHOW COLUMNS FROM t FROM d LIKE ?'],
    [my, 'SHOW INDEX FROM t'],
    [my, 'SHOW CREATE TABLE t'],
    [my, 'SHOW GLOBAL VARIABLES LIKE ?'],
    [my, 'SHOW FULL PROCESSLIST'],
    [my, 'SHOW TABLE STATUS'],
    [my, 'SHOW WARNINGS'],
    [my, 'DESCRIBE t'],
    [my, 'EXPLAIN t'],
    [my, 'EXPLAIN SELECT a FROM t'],
    [my, 'EXPLAIN FORMAT = JSON SELECT a FROM t'],
    [my, 'ANALYZE TABLE t'],
    [my, 'OPTIMIZE TABLE t'],
    [my, 'CHECK TABLE t'],
    [my, 'REPAIR TABLE t'],
    [my, 'CALL p(?)'],
    [my, 'DO SLEEP(?)'],
    [my, 'PREPARE s FROM ?'],
    [my, 'EXECUTE s USING @a'],
    [my, 'DEALLOCATE PREPARE s'],
    // PostgreSQL.
    [pg, 'CREATE TABLE "users" ("id" SERIAL NOT NULL, "email" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "users_pkey" PRIMARY KEY ("id"))', 'CREATE TABLE "users" ("id" SERIAL NOT ?, "email" TEXT NOT ?, "createdAt" TIMESTAMP(3) NOT ? DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "users_pkey" PRIMARY KEY ("id"))'],
    [pg, 'CREATE TABLE IF NOT EXISTS public.t (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, a character varying(255) COLLATE "C", b timestamp with time zone DEFAULT now() NOT NULL, c int [ ], d numeric(10,2) CHECK (d > 0), e text REFERENCES p (id) ON DELETE CASCADE, f bigint GENERATED BY DEFAULT AS IDENTITY, g int GENERATED ALWAYS AS (1) STORED, UNIQUE (a, b), FOREIGN KEY (e) REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED)', 'CREATE TABLE IF NOT EXISTS public.t ?'],
    [pg, 'CREATE TEMP TABLE t (a int) ON COMMIT DROP'],
    [pg, 'CREATE UNLOGGED TABLE t (a int) WITH (fillfactor = ?)'],
    [pg, 'CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (?) TO (?)'],
    [pg, 'CREATE TABLE t (a int) PARTITION BY RANGE (a)'],
    [pg, 'CREATE TABLE t (LIKE u INCLUDING ALL)'],
    [pg, 'CREATE TABLE t AS SELECT a FROM u'],
    [pg, 'CREATE UNIQUE INDEX "i" ON "t" ("a")'],
    [pg, 'CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t USING gin (a) INCLUDE (b) WITH (fastupdate = ?) WHERE b = c', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS i ?'],
    [pg, 'CREATE OR REPLACE VIEW v AS SELECT a FROM t'],
    [pg, 'CREATE MATERIALIZED VIEW mv AS SELECT a FROM t WITH NO DATA'],
    [pg, 'REFRESH MATERIALIZED VIEW CONCURRENTLY mv'],
    [pg, 'CREATE SEQUENCE s START WITH ? INCREMENT BY ?'],
    [pg, 'CREATE TYPE "Role" AS ENUM (?, ?)'],
    [pg, 'ALTER TYPE "Role" ADD VALUE ?'],
    [pg, 'ALTER TYPE "Role" RENAME TO "Role_old"'],
    [pg, 'ALTER SCHEMA a RENAME TO b'],
    [pg, 'ALTER TABLE "t" ADD CONSTRAINT "c" FOREIGN KEY ("a") REFERENCES "p"("id") ON DELETE CASCADE ON UPDATE CASCADE'],
    [pg, 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a text DEFAULT ? NOT NULL', 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a ?'],
    [pg, 'ALTER TABLE t ALTER COLUMN a TYPE varchar(10) USING a::varchar, ALTER COLUMN b SET NOT NULL, DROP COLUMN c', 'ALTER TABLE t ALTER COLUMN a TYPE varchar(10) USING a::varchar, ALTER COLUMN b SET NOT ?, DROP COLUMN c'],
    [pg, 'ALTER TABLE t ALTER COLUMN a SET DEFAULT nextval(?::regclass)'],
    [pg, 'ALTER TABLE t ALTER COLUMN a DROP DEFAULT'],
    [pg, 'ALTER TABLE t RENAME COLUMN a TO b'],
    [pg, 'ALTER TABLE t RENAME TO u'],
    [pg, 'ALTER TABLE t OWNER TO app'],
    [pg, 'ALTER TABLE t ENABLE ROW LEVEL SECURITY'],
    [pg, 'ALTER TABLE t SET SCHEMA s'],
    [pg, 'ALTER TABLE ONLY t ADD CONSTRAINT u UNIQUE (a)'],
    [pg, 'ALTER INDEX a RENAME TO b'],
    [pg, 'ALTER SEQUENCE s OWNED BY t.a'],
    [pg, 'ALTER VIEW v RENAME TO w'],
    [pg, 'DROP TABLE IF EXISTS "t" CASCADE'],
    [pg, 'DROP INDEX CONCURRENTLY IF EXISTS i'],
    [pg, 'DROP VIEW v, w'],
    [pg, 'DROP MATERIALIZED VIEW mv'],
    [pg, 'DROP TYPE t'],
    [pg, 'DROP DOMAIN d'],
    [pg, 'DROP SCHEMA a CASCADE'],
    [pg, 'DROP FUNCTION f(int, text)'],
    [pg, 'DROP TRIGGER IF EXISTS t ON u', 'DROP TRIGGER IF EXISTS t ?'],
    [pg, 'TRUNCATE TABLE "t" RESTART IDENTITY CASCADE'],
    [pg, 'COMMENT ON COLUMN "t"."a" IS ?'],
    [pg, 'COMMENT ON TABLE t IS NULL', 'COMMENT ON TABLE t IS ?'],
    [pg, 'SHOW server_version'],
    [pg, 'SHOW TIME ZONE'],
    [pg, 'RESET ALL'],
    [pg, 'DISCARD ALL'],
    [pg, 'LISTEN ch'],
    [pg, 'UNLISTEN *'],
    [pg, 'NOTIFY ch, ?'],
    [pg, 'DECLARE c CURSOR FOR SELECT a FROM t'],
    [pg, 'FETCH ? FROM c'],
    [pg, 'FETCH ALL IN c'],
    [pg, 'MOVE FORWARD ? IN c'],
    [pg, 'CLOSE c'],
    [pg, 'VACUUM ANALYZE t'],
    [pg, 'VACUUM (ANALYZE, VERBOSE) t'],
    [pg, 'ANALYZE t'],
    [pg, 'CLUSTER t USING i'],
    [pg, 'REINDEX TABLE t'],
    [pg, 'LOCK TABLE t IN ACCESS EXCLUSIVE MODE'],
    [pg, 'PREPARE p AS SELECT ?'],
    [pg, 'EXECUTE p'],
    [pg, 'DEALLOCATE p'],
    [pg, 'CALL p(?)'],
    [pg, 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT ?'],
    [pg, 'EXPLAIN ANALYZE SELECT ?'],
    [pg, 'COPY t TO STDOUT'],
    [pg, 'COPY t FROM STDIN'],
    [pg, 'COPY (SELECT ?) TO STDOUT'],
    // SQLite.
    [lite, 'CREATE TABLE "users" ("id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "email" TEXT NOT NULL, "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)', 'CREATE TABLE "users" ("id" INTEGER NOT ? PRIMARY KEY AUTOINCREMENT, "email" TEXT NOT ?, "at" DATETIME NOT ? DEFAULT CURRENT_TIMESTAMP)'],
    [lite, 'CREATE TABLE IF NOT EXISTS t (id integer PRIMARY KEY, a varchar(255) NOT NULL UNIQUE, b decimal(10,2), c text COLLATE NOCASE, d boolean DEFAULT ?, e REFERENCES p (id) ON DELETE CASCADE, CONSTRAINT u UNIQUE (a), FOREIGN KEY (b) REFERENCES p (id))', 'CREATE TABLE IF NOT EXISTS t ?'],
    [lite, 'CREATE TABLE t (a, b)'],
    [lite, 'CREATE TABLE t (a INTEGER PRIMARY KEY) WITHOUT ROWID, STRICT'],
    [lite, 'CREATE TEMP TABLE t (a)'],
    [lite, 'CREATE TABLE t AS SELECT a FROM u'],
    [lite, 'CREATE UNIQUE INDEX "u" ON "users"("email")', 'CREATE UNIQUE INDEX "u" ON ? (?)'],
    [lite, 'CREATE INDEX i ON t (a) WHERE a > ?'],
    [lite, 'CREATE VIEW v AS SELECT a FROM t'],
    [lite, 'CREATE VIRTUAL TABLE f USING fts5(?)'],
    [lite, 'ALTER TABLE "users" ADD COLUMN "age" INTEGER', 'ALTER TABLE "users" ADD COLUMN ? INTEGER'],
    [lite, 'ALTER TABLE a RENAME TO b'],
    [lite, 'ALTER TABLE a RENAME COLUMN b TO c'],
    [lite, 'ALTER TABLE a DROP COLUMN b'],
    [lite, 'DROP TABLE IF EXISTS "a"'],
    [lite, 'DROP INDEX i'],
    [lite, 'VACUUM'],
    [lite, 'ANALYZE'],
    [lite, 'REINDEX'],
    [lite, 'EXPLAIN QUERY PLAN SELECT a FROM t'],
  ];
  for (const [fn, sql, expected] of REALISTIC) {
    it(sql.slice(0, 96), () => {
      const out = fn(sql);
      const norm = (s: string) => s.replace(/\s+/g, ' ').replace(/\s*([(),=])\s*/g, '$1').toLowerCase();
      assert.equal(out.classification, 'recognized', out.sql);
      const literals = (s: string) => s.replace(/'[^']*'/g, '?').replace(/\b\d+(\.\d+)?\b/g, '?');
      assert.equal(norm(out.sql), norm(literals(expected ?? sql)), out.sql);
    });
  }
});

describe('the grammar itself', () => {
  it('every rule compiles: a mistake in a pattern fails here, not on a statement in production', () => {
    assert.ok(compileAllRules() > 50);
  });
});

describe('N-5: nesting and size are bounded', () => {
  const UNIT = 'SET STATEMENT FOR EXPLAIN ';
  const chain = (chars: number) => `${UNIT.repeat(Math.floor((chars - 40) / UNIT.length))}SELECT 'x'`;

  it('the statement that overflowed the stack at the default limit is recorded and counted, and is fast', () => {
    const lens = LENS();
    const ctx = lens.beginRequest('GET', '/x');
    const t0 = performance.now();
    lens.record({ sql: chain(50_000), parameters: [], durationMs: 150, startedAt: Date.now(), engine: 'mysql', source: 't', context: ctx });
    const ms = performance.now() - t0;
    lens.endRequest(ctx, 200, '/x');
    assert.equal(lens.store.counters.internalErrors, 0);
    assert.equal(lens.store.eventCount, 1);
    assert.equal(lens.request(ctx.id)!.request.queryCount, 1);
    assert.ok(ms < 100, `${ms} ms`);
    assert.equal(lens.store.getEvents()[0]!.info.structureWithheld, true);
    lens.close();
  });

  it('at most two wrappers, one of each', () => {
    assert.equal(my('SET STATEMENT a = 1 FOR EXPLAIN SELECT 1').classification, 'recognized');
    assert.equal(my('EXPLAIN SELECT 1').classification, 'recognized');
    for (const sql of ['EXPLAIN EXPLAIN SELECT 1', 'SET STATEMENT a = 1 FOR SET STATEMENT b = 2 FOR SELECT 1', 'EXPLAIN SET STATEMENT a = 1 FOR SELECT 1', 'SET STATEMENT a = 1 FOR EXPLAIN SET STATEMENT b = 2 FOR SELECT 1', 'SET STATEMENT a = 1 FOR EXPLAIN EXPLAIN SELECT 1', 'DESC DESC t', 'DESCRIBE EXPLAIN SELECT 1']) {
      assert.equal(my(sql).classification, 'withheld', sql);
    }
    assert.equal(pg('EXPLAIN EXPLAIN SELECT 1').classification, 'withheld');
    assert.equal(lite('EXPLAIN EXPLAIN SELECT 1').classification, 'withheld');
  });

  it('the token limit: beyond it the input counts as truncated, and memory stays bounded', () => {
    const sql = `SELECT ${'a,'.repeat(MAX_TOKENS)}b`;
    const r = normalizeSql(sql, { dialect: 'postgres', maxInputLength: 10_000_000 });
    assert.equal(r.inputTruncated, true);
    assert.ok(r.sql.endsWith('/* truncated */'));
    const hidden = `SELECT 1 ${'/*!x*/ '.repeat(MAX_TOKENS + 10)}`;
    assert.equal(normalizeSql(hidden, { dialect: 'mysql', maxInputLength: 10_000_000 }).inputTruncated, true);
    // The limit cannot be met at the default input limit: it bounds raised limits only.
    assert.equal(normalizeSql(`SELECT ${'a,'.repeat(24_990)}b`, { dialect: 'postgres' }).inputTruncated, false);
  });

  it('DDL cut by a limit is not a recognized form', () => {
    const sql = `CREATE TABLE t (a INT, ${'b INT,'.repeat(20_000)} c INT) SECONDARY_ENGINE ${C}`;
    const r = normalizeSql(sql, { dialect: 'mysql', maxInputLength: 1000 });
    assert.equal(r.classification, 'withheld');
    noCanary('cut', r.sql);
  });

  // Each shape at the largest supported limit, in its own process with an explicit heap limit: a regression here is a fatal error nothing can catch.
  it('largest supported input, 128 MB heap, own process: no shape kills the process or takes seconds', () => {
    const script = `
      const { normalizeSql, SQLOrbit } = require(${JSON.stringify(require.resolve('../src'))});
      const unit = ${JSON.stringify(UNIT)};
      const n = 10000000;
      const shapes = [
        ['mysql', unit.repeat(Math.floor((n - 40) / unit.length)) + "SELECT 'x'"],
        ['mysql', 'EXPLAIN '.repeat(n / 8)],
        ['mysql', 'SET STATEMENT a = 1 FOR '.repeat(n / 24)],
        ['mysql', 'CREATE TABLE t (' + 'a INT,'.repeat(n / 6)],
        ['mysql', 'ALTER TABLE t ' + 'ADD a INT, '.repeat(n / 11)],
        ['mysql', 'SELECT 1 ' + '/*!x*/ '.repeat(n / 7)],
        ['postgres', 'SELECT ' + 'a,'.repeat(n / 2)],
        ['postgres', 'CREATE TABLE t (' + '('.repeat(n / 2)],
        ['sqlite', 'CREATE VIRTUAL TABLE v USING m(' + '('.repeat(n / 2)],
        ['sqlite', 'SELECT 1;'.repeat(n / 9)],
      ];
      for (const [dialect, sql] of shapes) {
        const t = performance.now();
        const r = normalizeSql(sql, { dialect, maxInputLength: n });
        const ms = performance.now() - t;
        if (ms > 3000) throw new Error(sql.slice(0, 30) + ' took ' + ms);
        if (r.sql.includes('x y z')) throw new Error('impossible');
      }
      console.log('ok');
    `;
    const r = spawnSync(process.execPath, ['--no-warnings', '--max-old-space-size=128', '-e', script], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr.slice(0, 600));
    assert.equal(r.stdout.trim(), 'ok');
  });
});

/**
 * Finding of the alpha.2 assessment of 2026-12-27 (resource-limits): the body of an executable comment had a token limit of its own, so one input could make
 * almost twice MAX_TOKENS, and a body cut at the limit was not reported. The tokens are counted where they arrive: at the statement policy.
 */
describe('the token limit holds for a statement and its executable comments together', () => {
  const words = (n: number) => 'x '.repeat(n);
  const body = (n: number) => `/*!${'x '.repeat(n).trimEnd()}*/`;
  const read = (t: TestContext, sql: string, dialect: 'mysql' | 'postgres' | 'sqlite' = 'mysql') => {
    const spy = t.mock.method(statementPolicy, 'applyStatementPolicy');
    const r = normalizeSql(sql, { dialect, maxInputLength: 10_000_000 });
    const made = (spy.mock.calls[0]!.arguments[0] as unknown[]).length;
    spy.mock.restore();
    return { ...r, made };
  };

  // Each makes `n` tokens and ends with its last one, so that one more is one too many.
  const shapes: Array<[string, (n: number) => string]> = [
    ['no comment', (n) => words(n).trimEnd()],
    ['a body at the end', (n) => `${words(n - 3)}${body(3)}`],
    ['one body and nothing else', (n) => body(n)],
    ['a body at the start', (n) => `${body(5)} ${words(n - 5).trimEnd()}`],
    ['two large bodies', (n) => `${words(10)}${body(60_000)} ${body(n - 60_010)}`],
    ['many bodies', (n) => `${words(n % 7)}${Array(Math.floor(n / 7)).fill(body(7)).join(' ')}`],
    ['a MariaDB comment with a version', (n) => `${words(n - 4)}/*M!100100 x x x x*/`],
  ];
  for (const [name, make] of shapes) {
    it(`${name}: the limit is met exactly, and not passed`, (t) => {
      for (const [n, truncated] of [[MAX_TOKENS - 1, false], [MAX_TOKENS, false], [MAX_TOKENS + 1, true], [MAX_TOKENS + 2, true]] as const) {
        const r = read(t, make(n));
        assert.equal(r.made, Math.min(n, MAX_TOKENS), `${n}`);
        assert.equal(r.inputTruncated, truncated, `${n}`);
        assert.equal(r.patternsReadable && truncated, false, `${n}`);
      }
    });
  }

  it('PostgreSQL and SQLite, which have no such comments', (t) => {
    for (const dialect of ['postgres', 'sqlite'] as const) for (const [n, truncated] of [[MAX_TOKENS, false], [MAX_TOKENS + 1, true]] as const) {
      const r = read(t, `${words(n - 1)}/*! x x x */ x`, dialect);
      assert.deepEqual([r.made, r.inputTruncated], [Math.min(n, MAX_TOKENS), truncated], dialect);
    }
  });

  it('a body far past the limit: bounded, reported, and nothing behind it is kept', (t) => {
    const head = `SELECT ${'a, '.repeat(49_990)}a`;
    for (const sql of [`${head} ${body(90_000)}`, `${head} ${body(90_000)} FROM ${C} WHERE ${C} = 1`, `SELECT 1 ${body(MAX_TOKENS + 10)}`, `SELECT 1 ${body(MAX_TOKENS + 10)}; CREATE ROLE ${C}`]) {
      const r = read(t, sql);
      assert.equal(r.made, MAX_TOKENS);
      assert.equal(r.inputTruncated, true);
      noCanary(sql.slice(0, 20), r.sql);
      assert.ok(r.sql.endsWith('/* truncated */') || r.classification === 'withheld', r.sql.slice(-60));
    }
  });

  it('a statement cut in a body feeds no heuristic', () => {
    const lens = new SQLOrbit({ enabled: true, maxInputLength: 1_000_000 }, silentLogger, { NODE_ENV: 'test' });
    const ctx = lens.beginRequest('GET', '/x');
    const record = (n: number) => lens.record({ sql: `SELECT a FROM t ${body(n)}`, parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'mysql', source: 't', context: ctx })!;
    const cut = record(MAX_TOKENS + 10);
    lens.endRequest(ctx, 200, '/x');
    assert.equal(cut.info.sql, 'SELECT a FROM t /* truncated */');
    assert.equal(cut.paramHash, undefined);
    assert.equal(lens.store.counters.internalErrors, 0);
    lens.close();
  });

  it('a body that cannot be read to its end redacts the rest, as such text does outside a comment', () => {
    for (const body of ['/*!SQL_NO_CACHE \x01 */', '/*! \x7f*/', '/*!40001 SQL_NO_CACHE \x01 ; x */']) {
      const r = my(`SELECT ${body} ${C} FROM t`);
      assert.equal(r.remainderRedacted, true, body);
      assert.equal(r.classification, 'withheld', body);
      noCanary(body, r.sql);
    }
  });
});

/**
 * resource-limits, the assessment of 41948c7: with no ")", the arguments of a SQLite virtual table become "?" and ")". Those are two tokens for what
 * follows the "(", even for one token or none, so a full stream grew past MAX_TOKENS inside the statement policy. `after` is counted there: the tokens
 * before the last statement, and those of it as the policy reads them (the argument of contextOf), when the arguments have been replaced.
 */
describe('the token limit holds after the arguments of a virtual table are replaced', () => {
  const V = 'CREATE VIRTUAL TABLE v USING m(';
  const V_TOKENS = 7;
  const WITHHELD = `CREATE VIRTUAL TABLE ${W}`;
  const read = (t: TestContext, sql: string, maxInputLength = 10_000_000) => {
    const policy = t.mock.method(statementPolicy, 'applyStatementPolicy');
    const grammar = t.mock.method(clauseGrammar, 'contextOf');
    const r = normalizeSql(sql, { dialect: 'sqlite', maxInputLength });
    const input = policy.mock.calls[0]!.arguments[0];
    const view = grammar.mock.calls.at(-1)!.arguments[0];
    const kept = policy.mock.calls[0]!.result!.tokens.length;
    policy.mock.restore();
    grammar.mock.restore();
    return { ...r, before: input.length, after: input.findIndex((x) => x === view[0]) + view.length, kept };
  };
  /** A SELECT of `n` tokens, its ";" included. */
  const select = (n: number) => `SELECT ${'x '.repeat(n - 2)}; `;

  // What follows the "(", and how many tokens it makes. Two or more leave room for the two that replace them.
  const tails: Array<[string, number]> = [['', 0], [C, 1], [`a ${C}`, 2], [`a, ${C}`, 3], [`;${C};`, 3]];
  for (const [tail, k] of tails) {
    it(`${k} token(s) after the "(": ${tail || 'none'}`, (t) => {
      for (const n of [MAX_TOKENS - 3, MAX_TOKENS - 2, MAX_TOKENS - 1, MAX_TOKENS]) {
        const r = read(t, `${select(n - V_TOKENS - k)}${V}${tail}`);
        const fits = n - k + 2 <= MAX_TOKENS;
        assert.equal(r.before, n);
        assert.equal(r.after, fits ? n - k + 2 : n - k, `${n}`);
        assert.ok(r.after <= MAX_TOKENS && r.kept <= MAX_TOKENS, `${n}`);
        assert.equal(r.inputTruncated, false, `${n}`);
        assert.equal(r.classification, fits ? 'recognized' : 'withheld', `${n}`);
        assert.ok(r.sql.endsWith(fits ? `; ${V}?)` : `; ${WITHHELD}`), r.sql.slice(-90));
        noCanary(`${n}`, r.sql);
      }
    });
  }

  it('a statement that is cut at the limit, with text left unread', (t) => {
    for (const [k, tail] of [[0, `${C}, b)`], [1, `${C}, b)`], [0, `)`], [1, `a); SELECT ${C}`]] as const) {
      const r = read(t, `${select(MAX_TOKENS - V_TOKENS - k)}${V}${tail}`);
      assert.deepEqual([r.before, r.after, r.inputTruncated, r.classification, r.patternsReadable], [MAX_TOKENS, MAX_TOKENS - k, true, 'withheld', false], tail);
      assert.ok(r.sql.endsWith(`; ${WITHHELD}`));
      noCanary(tail, r.sql);
    }
  });

  it('a statement that is cut by maxInputLength at the "(", at the limit and far below it', (t) => {
    const full = `${select(MAX_TOKENS - V_TOKENS)}${V}`;
    const r = read(t, `${full}${C})`, full.length);
    assert.deepEqual([r.after, r.inputTruncated, r.classification], [MAX_TOKENS, true, 'withheld']);
    noCanary('at the limit', r.sql);
    const small = read(t, `${V}${C})`, V.length);
    assert.deepEqual([small.after, small.inputTruncated, small.sql], [V_TOKENS + 2, true, `${V}?) /* truncated */`]);
  });

  it('nothing but the one statement, behind EXPLAIN too', (t) => {
    for (const head of ['', 'EXPLAIN ', 'EXPLAIN QUERY PLAN ']) {
      const words = head.split(' ').length - 1;
      const r = read(t, `${head}CREATE VIRTUAL TABLE ${'v '.repeat(MAX_TOKENS - 6 - words)}USING m(`);
      assert.deepEqual([r.before, r.after, r.classification], [MAX_TOKENS, MAX_TOKENS, 'withheld'], head);
    }
  });

  it('an earlier table whose arguments were replaced makes room, so nothing is withheld', (t) => {
    const first = `CREATE VIRTUAL TABLE w USING m(${'x '.repeat(MAX_TOKENS - 2 * V_TOKENS - 2)}); `;
    const r = read(t, `${first}${V}`);
    assert.equal(r.before, MAX_TOKENS);
    assert.deepEqual([r.kept, r.classification, r.sql], [2 * V_TOKENS + 5, 'recognized', `CREATE VIRTUAL TABLE w USING m(?); ${V}?)`]);
  });
});

describe('N-6: no digest of a withheld statement', () => {
  it('a withheld statement typed SELECT keeps no hash of its text, keyed or not', () => {
    const lens = LENS();
    const ctx = lens.beginRequest('GET', '/x');
    const record = (sql: string, engine = 'postgres') => lens.record({ sql, parameters: [], durationMs: 1, startedAt: Date.now(), engine, source: 't', context: ctx });
    const events = [record(`SELECT 1; CREATE ROLE r PASSWORD '${C}'`)!, record(`SELECT 1; CREATE ROLE r PASSWORD 'other'`)!, record(`SELECT a FROM t WHERE b = 'x\\' AND c = '${C}'`)!, record(`/*!CREATE*/ TABLE a (b INT) o = ${C}`, 'mysql')!, record(`SELECT 1 AS a CREATE ROLE ${C}`, 'mssql')!];
    lens.endRequest(ctx, 200, '/x');
    for (const e of events) {
      assert.equal(e.paramHash, undefined, e.info.sql);
      assert.equal(e.rowKeyHash, undefined, e.info.sql);
      assert.equal(e.info.structureWithheld, true, e.info.sql);
    }
    const kept = record('SELECT a FROM t WHERE b = 1')!;
    assert.notEqual(kept.paramHash, undefined, 'the control: a recognized SELECT still has one, for the N+1 heuristic');
    lens.close();
  });
});

describe('N-7: withheld and partial statements make no finding of their own', () => {
  const findingsOf = (engine: string, statements: string[]) => {
    const lens = LENS();
    const ctx = lens.beginRequest('GET', '/x');
    for (const sql of statements) lens.record({ sql, parameters: [], durationMs: 1, startedAt: Date.now(), engine, source: 't', context: ctx });
    lens.endRequest(ctx, 200, '/x');
    const snap = lens.snapshot();
    const out = { kinds: snap.warnings.map((w) => w.kind), rows: snap.fingerprints.map((f) => ({ sql: f.sql, type: f.statementType, withheld: f.structureWithheld === true, count: f.count })) };
    assert.equal(lens.request(ctx.id)!.request.queryCount, statements.length, 'counted whatever it held');
    lens.close();
    return out;
  };
  const many = (f: (i: number) => string) => Array.from({ length: 25 }, (_, i) => f(i));
  const NO_PATTERN = (kinds: string[]) => !kinds.includes('possible-n-plus-one') && !kinds.includes('repeated-identical-query');

  it('controls: a real N+1 and a real repeated query are still found', () => {
    assert.ok(findingsOf('postgres', many((i) => `SELECT * FROM users WHERE id = ${i}`)).kinds.includes('possible-n-plus-one'));
    assert.ok(findingsOf('postgres', many(() => 'SELECT * FROM users WHERE id = 1')).kinds.includes('repeated-identical-query'));
  });

  for (const [name, engine, f] of [
    ['DDL in a comment with a visible SELECT', 'mysql', (i: number) => `/*!CREATE TABLE t${i} (a INT) */ SELECT 1 AS a`],
    ['GRANT hidden with a visible SELECT', 'mysql', (i: number) => `/*!GRANT*/ SELECT ON t${i} TO u`],
    ['a procedure behind CREATE OR', 'mysql', (i: number) => `/*!CREATE OR*/ REPLACE PROCEDURE p${i}() SELECT 1`],
    ['a statement hidden whole', 'mysql', (i: number) => `/*!DROP TABLE t${i}*/`],
    ['T-SQL behind a SELECT head', 'mssql', (i: number) => `SELECT 1 AS a EXEC wp v${i}`],
    ['ambiguous quoting, MySQL', 'mysql', (i: number) => `SELECT a FROM t WHERE b = 'x\\' AND c = ${i}`],
    ['ambiguous quoting, PostgreSQL', 'postgres', (i: number) => `SELECT a FROM t WHERE b = 'x\\' AND c = ${i}`],
    ['a withheld statement after a SELECT', 'postgres', (i: number) => `SELECT 1; CREATE ROLE r${i}`],
    ['a role', 'postgres', (i: number) => `CREATE ROLE r${i}`],
  ] as Array<[string, string, (i: number) => string]>) {
    it(name, () => {
      const out = findingsOf(engine, many(f));
      assert.ok(NO_PATTERN(out.kinds), JSON.stringify(out.kinds));
      assert.ok(out.rows.every((r) => r.withheld), JSON.stringify(out.rows));
      assert.ok(out.rows.every((r) => r.sql !== ''));
    });
  }

  it('a withheld statement between two reads does not become what precedes an N+1', () => {
    const lens = LENS();
    const ctx = lens.beginRequest('GET', '/x');
    const record = (sql: string) => lens.record({ sql, parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 't', context: ctx });
    record('CREATE ROLE r');
    for (let i = 0; i < 25; i++) record(`SELECT * FROM users WHERE id = ${i}`);
    lens.endRequest(ctx, 200, '/x');
    const finding = lens.snapshot().warnings.find((w) => w.kind === 'possible-n-plus-one')!;
    assert.ok(!JSON.stringify(finding).includes('CREATE ROLE'));
    lens.close();
  });

  it('the fingerprint of a withheld kind is the label\'s alone, and a guess cannot be confirmed with it', () => {
    const a = pg(`CREATE ROLE r PASSWORD '${C}'`);
    const b = pg(`CREATE ROLE r PASSWORD 'guess'`);
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(a.fingerprint, fingerprintOf(`CREATE ROLE ${W}`));
    // Neither ambiguity nor a cut may tell two withheld statements apart.
    assert.equal(pg(`CREATE ROLE r PASSWORD 'a\\' 'b'`).fingerprint, a.fingerprint);
    assert.equal(normalizeSql(`CREATE ROLE r PASSWORD '${C}'`, { dialect: 'postgres', maxInputLength: 12 }).fingerprint, a.fingerprint);
  });

  it('a recognized, redacted statement before a withheld one stays and is part of the fingerprint; the withheld part adds only its label', () => {
    for (const normalize of [my, pg, lite]) {
      const a = normalize(`SELECT '${C}' FROM t; CREATE ROLE r PASSWORD '${C}'`);
      const b = normalize(`SELECT 'guess' FROM t; CREATE ROLE other PASSWORD 'guess'`);
      assert.equal(a.sql, `SELECT ? FROM t; CREATE ROLE ${W}`);
      noCanary('prefix', a.sql);
      assert.equal(a.fingerprint, b.fingerprint, 'neither the redacted literal nor the withheld text changes it');
      assert.equal(a.fingerprint, fingerprintOf(a.sql));
      assert.notEqual(a.fingerprint, fingerprintOf(`CREATE ROLE ${W}`), 'the kept prefix is part of the fingerprint');
      assert.notEqual(normalize(`SELECT 1 FROM u; CREATE ROLE r`).fingerprint, a.fingerprint);
    }
  });
});

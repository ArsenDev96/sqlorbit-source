import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Body, Controller, Get, HttpCode, Inject, NotFoundException, Param, ParseIntPipe, Post } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditLog, Post as PostEntity, Setting, User } from './entities';

export const DATA_SOURCE = 'DATA_SOURCE';

/**
 * Routes that deliberately produce the query patterns SQLOrbit should see.
 * Each one documents the expected outcome; the integration tests assert it.
 */
@Controller()
export class DemoController {
  constructor(@Inject(DATA_SOURCE) private readonly ds: DataSource) {}

  @Get('health')
  health() {
    return { ok: true }; // no queries
  }

  /** Normal: one SELECT. */
  @Get('users')
  async users() {
    return this.ds.getRepository(User).find({ select: { id: true, name: true }, order: { id: 'ASC' } });
  }

  /** Parameterized lookup: route template /users/:id, id is a bound parameter. */
  @Get('users/:id')
  async user(@Param('id', ParseIntPipe) id: number) {
    const user = await this.ds.getRepository(User).findOne({ where: { id }, select: { id: true, name: true } });
    if (!user) throw new NotFoundException();
    return user;
  }

  /** Classic N+1: one query for the users, then one query per user for their posts. Expected: possible N+1. */
  @Get('posts/n-plus-one')
  async nPlusOne() {
    const users = await this.ds.getRepository(User).find({ order: { id: 'ASC' } });
    const result = [];
    for (const u of users) {
      const posts = await this.ds.getRepository(PostEntity).find({ where: { author: { id: u.id } } });
      result.push({ user: u.name, posts: posts.length });
    }
    return result;
  }

  /** The same data in one round trip via a relation join. Expected: no warning. */
  @Get('posts/joined')
  async joined() {
    const users = await this.ds.getRepository(User).find({ relations: { posts: true }, order: { id: 'ASC' } });
    return users.map((u) => ({ user: u.name, posts: u.posts.length }));
  }

  /** Slow: SLEEP on the server. Expected: slow-query warning, no N+1. */
  @Get('slow')
  async slow() {
    await this.ds.query('SELECT SLEEP(?) AS slept', [0.3]);
    return { slept: 0.3 };
  }

  /** Legitimate repetition below the threshold (3 lookups). Expected: no warning. */
  @Get('repeated/few')
  async fewLookups() {
    const repo = this.ds.getRepository(User);
    const out = [];
    for (const id of [1, 2, 3]) out.push(await repo.findOne({ where: { id }, select: { id: true } }));
    return out.length;
  }

  /** Pagination loop with a moving OFFSET. Expected: not reported as N+1. */
  @Get('repeated/paginated')
  async paginated() {
    const repo = this.ds.getRepository(PostEntity);
    let total = 0;
    for (let page = 0; page < 6; page++) {
      const rows = await repo.find({ order: { id: 'ASC' }, take: 5, skip: page * 5 });
      total += rows.length;
    }
    return { total };
  }

  /** Bulk writes in a transaction. Expected: no warning (writes are not N+1 candidates). */
  @Post('repeated/bulk-insert')
  @HttpCode(201)
  async bulkInsert() {
    await this.ds.transaction(async (m) => {
      for (let i = 0; i < 10; i++) await m.getRepository(AuditLog).insert({ message: `import row ${i}` });
    });
    return { inserted: 10 };
  }

  /** Identical query re-run within one request. Expected: info-level "repeated identical" warning, not N+1. */
  @Get('repeated/identical')
  async identical() {
    const repo = this.ds.getRepository(Setting);
    let value = '';
    for (let i = 0; i < 6; i++) value = (await repo.findOneBy({ name: 'theme' }))?.value ?? '';
    return { value };
  }

  /** SQL error: missing table. Expected: error category missing-object. */
  @Get('errors/missing-table')
  async missingTable() {
    await this.ds.query('SELECT * FROM table_that_does_not_exist WHERE id = ?', [1]);
  }

  /** SQL error with a sensitive value in the driver message (duplicate e-mail). Expected: constraint, value redacted. */
  @Post('errors/duplicate')
  async duplicate() {
    await this.ds.getRepository(User).insert({ email: 'alice@example.test', name: 'dup', passwordHash: '0'.repeat(64) });
  }

  /**
   * Parameterized query with sensitive values (credentials in the WHERE clause).
   * Demo only: real applications must use a password hashing function such as argon2 or bcrypt.
   */
  @Post('auth/login')
  @HttpCode(200)
  async login(@Body() body: { email?: string; password?: string }) {
    const hash = createHash('sha256').update(String(body.password ?? '')).digest('hex');
    const user = await this.ds.getRepository(User).findOne({ where: { email: String(body.email ?? ''), passwordHash: hash }, select: { id: true } });
    return { ok: Boolean(user) };
  }

  /** Raw SQL with an inline secret literal (bad practice, but it happens). Expected: literal never stored. */
  @Get('sensitive/inline')
  async inline() {
    await this.ds.query("SELECT COUNT(*) AS n FROM user WHERE email = 'carol.secret@example.test' OR name = 'sk_test_INLINE_SECRET_123'");
    return { ok: true };
  }

  /** SQL whose identifier contains HTML. Expected: shown as inert text in the dashboard (XSS check). */
  @Get('edge/markup-identifier')
  async markupIdentifier() {
    await this.ds.query('SELECT 1 AS `<img src=x onerror=alert(document.domain)>`');
    return { ok: true };
  }

  /** Used by the concurrency test: two queries separated by a random pause. */
  @Get('concurrency/:id')
  async concurrency(@Param('id', ParseIntPipe) id: number) {
    await this.ds.query('SELECT ? AS marker', [id]);
    await delay(Math.random() * 15);
    await this.ds.getRepository(User).count();
    return { id };
  }
}

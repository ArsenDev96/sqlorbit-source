import { SQLOrbitConfigError } from './options';

/**
 * Lets adapters that would record the same queries refuse to run together on
 * one SQLOrbit, where no reliable per-query hand-off exists between them
 * (e.g. an ORM adapter that only sees a query after it finished, and a
 * process-wide driver adapter that sees the same query at the driver).
 *
 * `claim(scope, owner)` registers `owner` for `scope` and returns a release
 * function. It throws a SQLOrbitConfigError when a different owner holds
 * `scope`; the same owner may hold it several times (released by count).
 */
export class AdapterClaims {
  private readonly holders = new Map<string, { owner: string; count: number }>();

  claim(scope: string, owner: string): () => void {
    const held = this.holders.get(scope);
    if (held && held.owner !== owner) {
      throw new SQLOrbitConfigError(
        `${owner} cannot be attached: ${held.owner} already records ${scope} queries on this SQLOrbit, and both would record the same queries. Use one of them.`,
      );
    }
    if (held) held.count++;
    else this.holders.set(scope, { owner, count: 1 });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const h = this.holders.get(scope);
      if (h && h.owner === owner && --h.count === 0) this.holders.delete(scope);
    };
  }

  /** The owner currently holding `scope`, if any. */
  holder(scope: string): string | undefined {
    return this.holders.get(scope)?.owner;
  }
}

/** Scope claimed by adapters that record every MySQL/MariaDB query sent through mysql2 in the process. */
export const MYSQL_CLAIM = 'MySQL/MariaDB';

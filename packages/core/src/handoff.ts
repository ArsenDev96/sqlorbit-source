import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestContext } from './types';

/**
 * Keeps one query from being recorded twice when a query-builder or ORM
 * adapter (Knex, Sequelize, Prisma) and a driver adapter (pg, mysql2) both see it.
 *
 * The higher-level adapter offers a query immediately before the library hands
 * it to the driver. The offer is keyed by the *parameter array object* the
 * library passes on or, for a query sent without parameters, by its exact SQL
 * text. A driver adapter that receives that same array object (or no parameter
 * array and exactly that SQL text) takes the offer, records the query itself
 * (it measures closer to the database and sees queries the higher-level
 * adapter never completes) and may use the offered SQL text. The higher-level
 * adapter then skips the query.
 *
 * Offers expire at the next microtask, which still leaves them visible to jobs
 * queued before that expiry. A builder adapter that sends the query to the
 * driver synchronously therefore withdraws its offer as soon as that call
 * returns ({@link QueryHandoff.withdraw}); a text-keyed offer must be withdrawn
 * this way, or an unrelated driver call with the same text could take it. An
 * offer nobody takes changes nothing. A driver query is only matched by its own
 * parameter array or, without one, by identical text. When matching fails, the
 * query is recorded twice, never lost.
 *
 * A library that copies the parameters and reaches the driver only after an
 * await (Prisma's driver adapters) uses {@link QueryHandoff.scope} instead: the
 * offer belongs to the async context of one statement, and a driver adapter
 * running inside that context takes it when its SQL text is identical, once.
 * Such an offer also carries the request context the offering adapter decided
 * on, which the driver adapter records instead of its own.
 */
export class QueryHandoff {
  private readonly offers = new WeakMap<object, HandoffOffer>();
  private readonly textOffers = new Map<string, HandoffOffer>();
  /** The parameter array each array-keyed offer is registered under (for withdraw()). */
  private readonly keys = new WeakMap<HandoffOffer, object>();
  private readonly scoped = new AsyncLocalStorage<HandoffOffer>();

  /**
   * Runs `fn`, which sends exactly one statement with text `sql` to the driver, with an offer bound to
   * its async context. `context` is the request the offering adapter attributes the statement to.
   */
  scope<T>(sql: string, context: RequestContext | null, fn: (offer: HandoffOffer) => T): T {
    const offer: HandoffOffer = { sql, taken: false, context };
    return this.scoped.run(offer, () => fn(offer));
  }

  /**
   * Offers a query for the driver call that follows synchronously. `values` is the parameter array
   * the library passes to the driver; pass undefined when it sends the SQL without parameters.
   */
  offer(values: unknown, sql: string): HandoffOffer | undefined {
    const offer: HandoffOffer = { sql, taken: false };
    if (values !== null && typeof values === 'object') {
      this.offers.set(values, offer);
      this.keys.set(offer, values);
      queueMicrotask(() => {
        if (this.offers.get(values) === offer) this.offers.delete(values);
      });
      return offer;
    }
    if (typeof sql !== 'string' || sql === '') return undefined;
    this.textOffers.set(sql, offer);
    queueMicrotask(() => {
      if (this.textOffers.get(sql) === offer) this.textOffers.delete(sql);
    });
    return offer;
  }

  /**
   * Removes an offer that has not been taken, so no later driver call can take it. A builder adapter
   * that sends the query to the driver synchronously calls this right after that call returns: the
   * microtask expiry alone leaves the offer visible to every job already queued before it, where an
   * unrelated driver call with the same SQL text would take it and the builder would skip its own query.
   */
  withdraw(offer: HandoffOffer | undefined): void {
    if (!offer || offer.taken) return;
    const key = this.keys.get(offer);
    if (key !== undefined && this.offers.get(key) === offer) this.offers.delete(key);
    else if (key === undefined && this.textOffers.get(offer.sql) === offer) this.textOffers.delete(offer.sql);
  }

  /**
   * Called by a driver adapter with the parameter array it received (or undefined) and the SQL text.
   * Returns the offer it now owns, if any.
   */
  take(values: unknown, sql?: unknown): HandoffOffer | undefined {
    let offer: HandoffOffer | undefined;
    if (values !== null && typeof values === 'object') {
      offer = this.offers.get(values);
      if (offer) this.offers.delete(values);
    } else if (typeof sql === 'string') {
      offer = this.textOffers.get(sql);
      if (offer) this.textOffers.delete(sql);
    }
    if (!offer && typeof sql === 'string') {
      const scoped = this.scoped.getStore();
      if (scoped && !scoped.taken && scoped.sql === sql) offer = scoped;
    }
    if (offer) offer.taken = true;
    return offer;
  }
}

export interface HandoffOffer {
  /** SQL text as the offering adapter sees it (with placeholders). */
  readonly sql: string;
  /** Set when a driver adapter took the query over. */
  taken: boolean;
  /**
   * Scoped offers only: the request the offering adapter attributes the statement to (null: none).
   * The driver adapter records with it instead of the async context it runs in.
   */
  readonly context?: RequestContext | null;
}

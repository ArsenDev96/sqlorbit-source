import { createHash } from 'node:crypto';

/**
 * A dashboard token for in-process test instances, derived from a fixed public label. It is not a secret and protects
 * nothing; deriving it keeps a secret-looking literal out of the source. It satisfies the rules of `auth.token`
 * (packages/core/src/http/auth.ts, validateToken), which the tests that use it exercise by creating instances with it.
 */
export function fixtureDashboardToken(): string {
  return createHash('sha256').update('sqlorbit test fixture: dashboard token (not a secret)').digest('base64url').slice(0, 32);
}

import { isIPv4, isIPv6 } from 'node:net';
import { ownArray, SQLOrbitConfigError } from '../options';

/**
 * Host-header policy for the dashboard (SEC4-09).
 *
 * DNS rebinding lets a web page the developer visits send requests to a server that only the
 * developer's machine or network can reach, under the page's own host name, and read the
 * answers. Network-origin restrictions (a loopback binding, an `authorize` that trusts the peer
 * address, an IP-based guard) do not see the difference; the Host header does. Every dashboard
 * request must therefore name one of the allowed hosts, compared exactly after parsing.
 *
 * Host validation does not replace authentication: a non-browser client can send any Host.
 */

/** A parsed Host value: lower-case name (IPv6 in canonical bracketed form) and explicit port, if any. */
export interface HostName {
  readonly name: string;
  readonly port?: number;
}

/** Hosts accepted when `allowedHosts` is not configured: loopback only, on any port. */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = Object.freeze(['localhost', '127.0.0.1', '[::1]']);

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Browsers read a name whose last label is a number as an IPv4 address ("127.1", "0x7f.1", "2130706433"). */
const NUMERIC_LABEL_RE = /^(?:0x[0-9a-f]*|[0-9]+)$/;
const PORT_RE = /^[1-9][0-9]{0,4}$/;

/**
 * Parses a Host header value or an `allowedHosts` entry: a DNS name, a dotted-quad IPv4 address or
 * a bracketed IPv6 address, optionally followed by ":port". Anything else is `undefined`:
 * userinfo, paths, lists, wildcards, trailing dots, zone ids, non-ASCII names, non-canonical
 * IPv4 forms and ports with leading zeros or out of range.
 */
export function parseHost(value: string): HostName | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 261) return undefined;
  let name: string;
  let portText: string | undefined;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return undefined;
    const inner = value.slice(1, end);
    if (inner.includes('%') || !isIPv6(inner)) return undefined;
    name = new URL(`http://[${inner}]/`).hostname;
    const rest = value.slice(end + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return undefined;
      portText = rest.slice(1);
    }
  } else {
    const colon = value.indexOf(':');
    name = (colon === -1 ? value : value.slice(0, colon)).toLowerCase();
    if (colon !== -1) portText = value.slice(colon + 1);
    const labels = name.split('.');
    if (name.length > 253 || !labels.every((l) => LABEL_RE.test(l))) return undefined;
    if (NUMERIC_LABEL_RE.test(labels[labels.length - 1] as string) && !isIPv4(name)) return undefined;
  }
  if (portText === undefined) return { name };
  if (!PORT_RE.test(portText)) return undefined;
  const port = Number(portText);
  return port <= 65535 ? { name, port } : undefined;
}

/**
 * An immutable list of allowed hosts. An entry without a port allows that host on any port; an
 * entry with a port allows only a Host header naming exactly that port.
 */
export class HostAllowList {
  private readonly entries: readonly HostName[];

  constructor(hosts: readonly string[] = DEFAULT_ALLOWED_HOSTS) {
    if (!Array.isArray(hosts) || hosts.length === 0) {
      throw new SQLOrbitConfigError('allowedHosts must be a non-empty array of host names, e.g. ["dashboard.example.com"]');
    }
    // Own, dense entries only (G1-I4): a hole would otherwise be read through the array's prototype.
    this.entries = Object.freeze(
      ownArray('allowedHosts', hosts).map((entry: unknown) => {
        const parsed = typeof entry === 'string' ? parseHost(entry) : undefined;
        if (!parsed) {
          throw new SQLOrbitConfigError(
            `allowedHosts entry ${typeof entry === 'string' ? JSON.stringify(entry.slice(0, 80)) : typeof entry} is not a host name: ` +
              'use an exact name or address with an optional port ("dashboard.example.com", "10.0.0.5:8080", "[::1]"), without scheme, path or wildcard',
          );
        }
        return Object.freeze(parsed);
      }),
    );
  }

  allows(host: HostName): boolean {
    return this.entries.some((e) => e.name === host.name && (e.port === undefined || e.port === host.port));
  }
}

/**
 * Every Host value of a request, in order, from Node's `rawHeaders` (which, unlike `headers`,
 * keeps repeated Host lines).
 */
export function hostHeaderValues(rawHeaders: readonly string[] | undefined): string[] {
  const values: string[] = [];
  if (!Array.isArray(rawHeaders)) return values;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] as string).toLowerCase() === 'host') values.push(rawHeaders[i + 1] as string);
  }
  return values;
}

export type HostCheckResult = { ok: true; host: HostName } | { ok: false; reason: 'invalid_host' } | { ok: false; reason: 'host_not_allowed'; host: HostName };

/**
 * Checks the Host of one request. `values` are all its Host header lines; `target` is the request
 * target as received. Exactly one well-formed Host is required, and an absolute-form target
 * ("GET http://other/ HTTP/1.1"), which would name a second authority, is refused.
 */
export function checkHost(values: readonly string[], target: string | undefined, allowList: HostAllowList): HostCheckResult {
  if (values.length !== 1 || (target !== undefined && !target.startsWith('/'))) return { ok: false, reason: 'invalid_host' };
  const host = parseHost(values[0] as string);
  if (!host) return { ok: false, reason: 'invalid_host' };
  return allowList.allows(host) ? { ok: true, host } : { ok: false, reason: 'host_not_allowed', host };
}

/** A parsed host as text, for log messages (only ever built from a value that passed {@link parseHost}). */
export function formatHost(host: HostName): string {
  return host.port === undefined ? host.name : `${host.name}:${host.port}`;
}

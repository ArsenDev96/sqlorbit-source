import { isIPv4, isIPv6 } from 'node:net';

/**
 * Network-access policy for the dashboard (security assessment SA-02, owner decision option A).
 *
 * Unless remote access is enabled explicitly (`allowRemote: true`), the dashboard serves only
 * connections whose TCP peer is a loopback address, wherever it is served: its own server, or
 * mounted in an application that listens on every interface. The application keeps its own
 * listener; only dashboard requests are refused.
 *
 * Locality is decided from the connection's peer address alone. No header can make a request
 * local: Host, Origin, X-Forwarded-For and the like are written by the client. A forwarding header
 * can only make a request remote: it says a proxy or tunnel relayed the request, and that proxy
 * may be relaying anyone. A proxy on this host that adds no such header is indistinguishable from
 * a local client: the connection's peer is then the proxy, not the person behind it (G1-10,
 * documented in SECURITY.md as a deployment requirement).
 */

/**
 * Headers that proxies, tunnels, load balancers and CDNs add when they relay a request (standard,
 * de-facto X-Forwarded-*, and client-address headers of common products). Any one marks the
 * request as forwarded. A header can only make a request remote, so listing more never weakens.
 */
export const FORWARDING_HEADERS: readonly string[] = Object.freeze([
  'forwarded',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-forwarded-prefix',
  'x-forwarded-server',
  'x-forwarded-scheme',
  'x-forwarded-ssl',
  'x-original-forwarded-for',
  'x-original-host',
  'x-real-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'true-client-ip',
  'cf-connecting-ip',
  'fastly-client-ip',
  'x-envoy-external-address',
]);

/** Why a request was refused as not local. */
export type NetworkRefusal = 'remote_peer' | 'forwarded' | 'no_peer';

/** The eight 16-bit groups of a valid IPv6 address without zone id, embedded IPv4 included. */
function ipv6Groups(address: string): number[] {
  let a = address;
  const last = a.lastIndexOf(':');
  const tail = a.slice(last + 1);
  if (tail.includes('.')) {
    const [p, q, r, s] = tail.split('.').map(Number) as [number, number, number, number];
    a = `${a.slice(0, last + 1)}${((p << 8) | q).toString(16)}:${((r << 8) | s).toString(16)}`;
  }
  const [head = '', rest] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = rest === undefined ? [] : rest ? rest.split(':') : [];
  const groups = rest === undefined ? h : [...h, ...new Array<string>(8 - h.length - t.length).fill('0'), ...t];
  return groups.map((g) => parseInt(g, 16));
}

/**
 * True for a loopback peer address: IPv4 127.0.0.0/8, IPv6 ::1 in any spelling, and IPv4-mapped
 * loopback (`::ffff:127.0.0.1`, as a dual-stack listener reports IPv4 clients). Anything else is
 * not loopback: other addresses, zone ids, IPv4-compatible (`::127.0.0.1`) and NAT64 forms, host
 * names such as "localhost", and values with surrounding spaces.
 */
export function isLoopbackAddress(address: unknown): boolean {
  if (typeof address !== 'string') return false;
  const a = address.toLowerCase();
  if (isIPv4(a)) return a.startsWith('127.');
  if (a.includes('%') || !isIPv6(a)) return false;
  const g = ipv6Groups(a);
  if (g.length !== 8 || g.slice(0, 5).some((x) => x !== 0)) return false;
  if (g[5] === 0 && g[6] === 0 && g[7] === 1) return true; // ::1
  return g[5] === 0xffff && (g[6] as number) >> 8 === 127; // ::ffff:127.x.x.x
}

/**
 * The reason a request is not local, or `undefined` when it is: its connection's peer is loopback
 * and it carries no forwarding header. A missing peer address (a Unix socket or named pipe, which a
 * proxy may be serving) is not local.
 */
export function networkRefusal(peerAddress: string | undefined, headers: Record<string, unknown>): NetworkRefusal | undefined {
  if (!peerAddress) return 'no_peer';
  if (!isLoopbackAddress(peerAddress)) return 'remote_peer';
  for (const name of FORWARDING_HEADERS) if (Object.hasOwn(headers, name) && headers[name] !== undefined) return 'forwarded';
  return undefined;
}

/** Log text for the first refusal of an integration; names no address. */
export function networkRefusalMessage(reason: NetworkRefusal): string {
  const why =
    reason === 'forwarded'
      ? 'it carries a proxy forwarding header (Forwarded, Via, X-Forwarded-*, X-Real-IP or a CDN client-address header), so a proxy or tunnel relayed it'
      : reason === 'no_peer'
        ? 'its connection has no IP peer address (a Unix socket or named pipe)'
        : 'it comes from a non-loopback address';
  return (
    `dashboard request refused (403 remote_access_disabled): ${why}, and remote access is disabled. ` +
    'Open the dashboard from this machine or through an SSH tunnel, or set allowRemote: true and restrict who can reach it ' +
    '(SECURITY.md, "Network exposure and remote access"). Further refusals are not logged.'
  );
}

import * as net from 'node:net';
import * as dns from 'node:dns';


/**
 * Outbound-address policy shared by the web proxy and the raw-socket bridge.
 *
 * Both surfaces let a page or a module ask this machine to open a connection on
 * its behalf, so both must refuse loopback, private, link-local and metadata
 * destinations. `safeLookup` is the enforcement point: it resolves a name,
 * drops every non-public address, and hands the winners to `net`/`tls` so the
 * socket cannot be redirected after the check (DNS rebinding).
 */

export class AddressBlockedError extends Error {
  constructor(message = 'Local addresses are not available through the browser') {
    super(message);
    this.name = 'AddressBlockedError';
    this.status = 403;
  }
}

export function assertPublicHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new AddressBlockedError();
  }
}

export function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(address)) {
    const host = address.toLowerCase();
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fc') || host.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(host)) return true;
    if (host.startsWith('::ffff:')) return isPrivateAddress(host.slice('::ffff:'.length));
    return false;
  }
  return true;
}

export function safeLookup(hostname, options, callback) {
  const host = String(hostname).replace(/^\[|\]$/g, '');
  try {
    assertPublicHost(host);
  } catch (error) {
    callback(error);
    return;
  }
  dns.lookup(host, { all: true, verbatim: true }, (error, addresses) => {
    if (error) {
      callback(error);
      return;
    }
    const family = options?.family;
    const safe = addresses.filter(
      address => !isPrivateAddress(address.address) && (!family || family === address.family),
    );
    if (!safe.length) {
      callback(new AddressBlockedError());
      return;
    }
    if (options?.all) callback(null, safe);
    else callback(null, safe[0].address, safe[0].family);
  });
}

/** `null` for a missing, malformed or disallowed port. */
export function parsePort(value, allowed) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (allowed && !allowed.has(port)) return null;
  return port;
}

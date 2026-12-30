// SSRF-protected outbound HTTP for BotivaScript ($httpGet / $httpPost).

import dns from 'node:dns/promises';
import net from 'node:net';
import { BvsRuntimeError } from '../../../packages/function-registry/src/context';

const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return (
      p[0] === 10 || p[0] === 127 || p[0] === 0 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127) ||
      (p[0] === 192 && p[1] === 0 && p[2] === 0) ||
      p[0] >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80') || low.startsWith('::ffff:') && isPrivateIp(low.replace('::ffff:', ''));
  }
  return true;
}

async function validateUrl(raw: string): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new BvsRuntimeError('BVS106', 'Invalid URL.'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BvsRuntimeError('BVS106', 'Only http(s) URLs are allowed.');
  if (url.username || url.password) throw new BvsRuntimeError('BVS106', 'Credentials in URLs are not allowed.');
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!ALLOWED_PORTS.has(port)) throw new BvsRuntimeError('BVS106', `Port ${port} is not allowed for outbound requests.`);
  const host = url.hostname;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new BvsRuntimeError('BVS106', 'Requests to local hosts are blocked.');
  }
  let addrs: { address: string }[] = [];
  if (net.isIP(host)) addrs = [{ address: host }];
  else {
    try { addrs = await dns.lookup(host, { all: true }); }
    catch { throw new BvsRuntimeError('BVS106', `Cannot resolve host: ${host}`); }
  }
  if (!addrs.length) throw new BvsRuntimeError('BVS106', `Cannot resolve host: ${host}`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new BvsRuntimeError('BVS106', 'Requests to private network addresses are blocked.');
  }
  return url;
}

export async function safeFetch(raw: string, opts: { method?: string; body?: string; headers?: Record<string, string> } = {}, redirects = 0): Promise<{ status: number; body: string }> {
  const url = await validateUrl(raw);
  const method = (opts.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new BvsRuntimeError('BVS106', `Method ${method} is not allowed.`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), {
      method,
      body: method === 'GET' ? undefined : (opts.body ?? ''),
      headers: { 'user-agent': 'BOTIVA-Agent/1.0', ...(opts.headers || {}) },
      redirect: 'manual',
      signal: controller.signal,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new BvsRuntimeError('BVS106', 'Redirect without location header.');
      if (redirects >= 3) throw new BvsRuntimeError('BVS106', 'Too many redirects.');
      const next = new URL(loc, url).toString();
      return await safeFetch(next, { ...opts, method: res.status === 303 ? 'GET' : method }, redirects + 1);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.subarray(0, MAX_BYTES).toString('utf8');
    return { status: res.status, body: text };
  } catch (e: any) {
    if (e instanceof BvsRuntimeError) throw e;
    if (e?.name === 'AbortError') throw new BvsRuntimeError('BVS106', 'HTTP request timed out.');
    throw new BvsRuntimeError('BVS106', `HTTP request failed: ${e?.message || 'network error'}`);
  } finally {
    clearTimeout(timer);
  }
}

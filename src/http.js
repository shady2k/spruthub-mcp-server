import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { hostHeaderValidation, toNodeHandler } from '@modelcontextprotocol/node';

const maxRequestBodySize = 64 * 1024;
const requestLimit = 120;
const concurrentLimit = 16;
const windowMs = 60_000;
const digest = value => createHash('sha256').update(value).digest();
const list = value => (value ?? '').split(',').map(item => item.trim()).filter(Boolean);

export async function startHttp(factory, env, reportError) {
  const host = env.MCP_HTTP_HOST || '127.0.0.1';
  const port = Number(env.MCP_HTTP_PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid HTTP port');

  const token = env.MCP_HTTP_TOKEN;
  if (!token || !/^[A-Za-z0-9._~+/-]{32,}=*$/.test(token) || token === env.SPRUTHUB_TOKEN) {
    throw new Error('Invalid HTTP bearer token');
  }
  const expected = digest(`Bearer ${token}`);
  const hosts = list(env.MCP_HTTP_ALLOWED_HOSTS);
  if (!hosts.length && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('HTTP host allowlist required');
  }
  const checkHost = hostHeaderValidation(hosts.length ? hosts : ['127.0.0.1', '::1', 'localhost']);
  const origins = new Set(list(env.MCP_HTTP_ALLOWED_ORIGINS));
  const handler = createMcpHandler(factory, { maxRequestBodySize, onerror: reportError });
  const handleMcp = toNodeHandler(handler, { maxRequestBodySize, onerror: reportError });
  let requests = 0;
  let inFlight = 0;
  let resetAt = 0;

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    if (!checkHost(req, res)) return;
    if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) {
      return res.writeHead(403).end();
    }
    if (req.url === '/health' && req.method === 'GET') return res.writeHead(204).end();
    if (req.url !== '/mcp') return res.writeHead(404).end();

    const now = performance.now();
    if (now >= resetAt) {
      requests = 0;
      resetAt = now + windowMs;
    }
    if (requests >= requestLimit || inFlight >= concurrentLimit) {
      return res.writeHead(429, { 'Retry-After': String(Math.ceil((resetAt - now) / 1000)) }).end();
    }
    requests++;

    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
    }

    inFlight++;
    try {
      await handleMcp(req, res);
    } catch {
      reportError();
      res.destroy();
    } finally {
      inFlight--;
    }
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await handler.close();
    throw error;
  }

  return {
    async close() {
      const drained = new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
      const deadline = setTimeout(() => server.closeAllConnections(), 5000);
      try {
        await drained;
      } finally {
        clearTimeout(deadline);
        server.closeAllConnections();
        await handler.close();
      }
    },
  };
}

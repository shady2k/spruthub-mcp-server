#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createHub, createServer } from './server.js';
import { startHttp } from './http.js';

export async function run(env = process.env) {
  const mode = env.MCP_TRANSPORT || 'stdio';
  const hub = createHub(env);
  const factory = () => createServer(hub, { enableAdmin: env.SPRUTHUB_ENABLE_ADMIN === 'true' });
  const reportError = () => console.error('MCP transport error');
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    transportReady.then(transport => transport.close().finally(() => hub.close()))
      .catch(() => {
        console.error('MCP shutdown failed');
        process.exitCode = 1;
      })
      .finally(removeListeners);
  };
  function removeListeners() {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.stdin.off('end', stop);
    process.stdin.off('close', stop);
  }

  if (mode !== 'stdio' && mode !== 'http') throw new Error('Invalid MCP_TRANSPORT');
  const transportReady = mode === 'http'
    ? startHttp(factory, env, reportError)
    : Promise.resolve(serveStdio(factory, { onerror: reportError }));

  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (mode === 'stdio') {
    process.stdin.once('end', stop);
    process.stdin.once('close', stop);
  }
  try {
    await transportReady;
  } catch (error) {
    removeListeners();
    await hub.close();
    throw error;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch(() => {
    console.error('MCP startup failed. Check transport settings and whether the HTTP port is available.');
    process.exitCode = 1;
  });
}

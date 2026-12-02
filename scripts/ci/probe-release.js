'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');

async function main() {
  assert.equal(process.env.DB_DRIVER, 'memory', 'the archive probe requires an isolated memory database');
  assert.ok(process.env.CRON_SECRET, 'the archive probe requires a local cron guard');
  // Only the probe makes HTTP requests, all to its own loopback port. The
  // application's Telegram client cannot send to the network during this run.
  const request = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('Application attempted outbound fetch during archive smoke'); };
  const app = require('../../api/index');
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const get = (route) => request(origin + route, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    const pages = ['/', '/admin', '/polls.html', '/deployments.html'];
    for (const page of pages) {
      const response = await get(page);
      assert.equal(response.status, 200, page);
      assert.match(await response.text(), /telegram-auth\.js/, page);
    }
    const css = await get('/theme.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
    assert.ok((await css.text()).trim().length > 0);
    const config = await get('/api/auth-config');
    assert.equal(config.status, 200);
    assert.equal((await config.json()).provider, 'telegram');
    const slots = await get('/api/slots');
    assert.equal(slots.status, 200);
    assert.deepEqual(await slots.json(), []);
    assert.equal((await get('/api/cron/scheduler')).status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });

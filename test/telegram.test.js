const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramClient } = require('../src/telegram');

test('Telegram client retries transient failures and returns the successful result', async () => {
  let calls = 0;
  const client = createTelegramClient({ tokens: { PRIMARY: 'token' }, fetchImpl: async () => {
    calls += 1;
    return new Response(JSON.stringify(calls < 3
      ? { ok: false, error_code: 500, description: 'temporary' }
      : { ok: true, result: { id: 1 } }), { headers: { 'Content-Type': 'application/json' } });
  } });
  assert.deepEqual(await client.call('PRIMARY', 'getMe', {}), { id: 1 });
  assert.equal(calls, 3);
});

test('Telegram client does not retry permanent API errors', async () => {
  let calls = 0;
  const client = createTelegramClient({ tokens: { PRIMARY: 'token' }, fetchImpl: async () => {
    calls += 1;
    return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'bad request' }),
      { headers: { 'Content-Type': 'application/json' } });
  } });
  await assert.rejects(client.call('PRIMARY', 'sendPoll', {}), {
    telegramCode: 400, telegramDescription: 'bad request',
    message: 'Telegram sendPoll failed: 400 bad request',
  });
  assert.equal(calls, 1);
});

test('each Telegram edit attempt receives a fresh timeout signal', async () => {
  const signals = [];
  const delays = [];
  const client = createTelegramClient({
    tokens: { PRIMARY: 'test-token' },
    sleepImpl: async ms => { delays.push(ms); },
    fetchImpl: async (_url, { signal }) => {
      signals.push(signal);
      if (signals.length === 1) throw new DOMException('Timed out', 'TimeoutError');
      return Response.json({ ok: true, result: true });
    },
  });
  assert.equal(await client.editMessage('PRIMARY', 1, 77, 'Confirmed'), true);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal instanceof AbortSignal));
  assert.notEqual(signals[0], signals[1]);
  assert.deepEqual(delays, [250]);
});

test('membership refresh calls abort a Telegram request that never answers', async () => {
  const methods = [];
  const client = createTelegramClient({
    tokens: { PRIMARY: 'test-token' },
    fetchImpl: (url, { signal }) => {
      methods.push(url.split('/').at(-1));
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  const options = { maxAttempts: 1, timeoutMs: 20 };
  await assert.rejects(client.getMe('PRIMARY', options), { name: 'TimeoutError' });
  await assert.rejects(client.call('PRIMARY', 'getChatMember', {
    chat_id: -1001, user_id: 7,
  }, options), { name: 'TimeoutError' });
  assert.deepEqual(methods, ['getMe', 'getChatMember']);
});

test('a Telegram edit honours a 15 second flood wait inline', async () => {
  const delays = [];
  let calls = 0;
  const client = createTelegramClient({
    tokens: { PRIMARY: 'test-token' },
    sleepImpl: async ms => { delays.push(ms); },
    fetchImpl: async () => ++calls === 1
      ? Response.json({ ok: false, error_code: 429, parameters: { retry_after: 15 } }, { status: 429 })
      : Response.json({ ok: true, result: true }),
  });
  assert.equal(await client.editMessage('PRIMARY', 1, 77, 'Confirmed'), true);
  assert.deepEqual(delays, [15_000]);
  assert.equal(calls, 2);
});

test('a Telegram edit defers a longer flood wait without sleeping or retrying early', async () => {
  const retryAfter = 16;
  let calls = 0;
  const client = createTelegramClient({
    tokens: { PRIMARY: 'test-token' },
    sleepImpl: () => assert.fail('the scheduler handles a longer flood wait'),
    fetchImpl: async () => {
      calls++;
      return Response.json({
        ok: false, error_code: 429, description: 'Too Many Requests',
        parameters: { retry_after: retryAfter },
      }, { status: 429 });
    },
  });
  await assert.rejects(client.editMessage('PRIMARY', 1, 77, 'Confirmed'), {
    telegramCode: 429, retryAfter,
  });
  assert.equal(calls, 1);
});

test('Telegram client resolves dynamic bot tokens and supports name sync calls', async () => {
  const seen = [];
  const client = createTelegramClient({
    resolveToken: async (botId) => `token-for-${botId}`,
    fetchImpl: async (url, init) => {
      seen.push({ url, body: JSON.parse(init.body) });
      const method = /\/([^/]+)$/.exec(url)[1];
      const result = method === 'getMyName' ? { name: 'User bot' } : true;
      return new Response(JSON.stringify({ ok: true, result }), {
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  assert.deepEqual(await client.getMyName('bot-123'), { name: 'User bot' });
  assert.equal(await client.getChat('bot-123', '998877'), true);
  assert.equal(await client.deleteWebhook('bot-123'), true);
  assert.equal(await client.getWebhookInfo('bot-123'), true);
  assert.equal(await client.deleteMessages('bot-123', '-1001', [7, 7, 8]), true);
  assert.equal(await client.deleteMessage('bot-123', '-1001', 9), true);
  assert.equal(await client.setMyName('bot-123', 'New bot name'), true);
  assert.match(seen[0].url, /bottoken-for-bot-123\/getMyName$/);
  assert.match(seen[1].url, /bottoken-for-bot-123\/getChat$/);
  assert.deepEqual(seen[1].body, { chat_id: '998877' });
  assert.match(seen[2].url, /bottoken-for-bot-123\/deleteWebhook$/);
  assert.deepEqual(seen[2].body, { drop_pending_updates: true });
  assert.match(seen[3].url, /bottoken-for-bot-123\/getWebhookInfo$/);
  assert.deepEqual(seen[3].body, {});
  assert.match(seen[4].url, /bottoken-for-bot-123\/deleteMessages$/);
  assert.deepEqual(seen[4].body, { chat_id: '-1001', message_ids: [7, 8] });
  assert.match(seen[5].url, /bottoken-for-bot-123\/deleteMessage$/);
  assert.deepEqual(seen[5].body, { chat_id: '-1001', message_id: 9 });
  assert.deepEqual(seen[6].body, { name: 'New bot name' });
});

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const ExcelJS = require('exceljs');
const { createMemoryDb } = require('../src/db/memory');
const { createServer, _private: serverPrivate } = require('../src/server');

test('release readiness stays private and fails closed when the database is unavailable', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const probe = (token) => fetch(`${baseUrl}/api/release-readiness`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    db.isReleaseDatabaseReady = () => assert.fail('an unauthorized probe reached the database');
    assert.equal((await probe('wrong')).status, 404);
    for (const [check, status] of [
      [async () => true, 204],
      [async () => false, 503],
      [async () => { throw new Error('database disconnected'); }, 503],
    ]) {
      db.isReleaseDatabaseReady = check;
      const response = await probe('fixture');
      assert.equal(response.status, status);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(await response.text(), '');
    }
  }, { releaseReadinessToken: 'fixture' });
});

function makeTelegram() {
  const polls = [];
  const messages = [];
  let seq = 0;
  return {
    polls,
    messages,
    async sendPoll(service, chatId, question, options) {
      seq += 1;
      polls.push({ service, chatId, question, options });
      return { poll_id: `TG-${seq}`, message_id: seq };
    },
    async sendMessage(service, chatId, html) {
      messages.push({ service, chatId, html });
    },
  };
}

async function withServer(run, serverOptions = {}) {
  const db = createMemoryDb();
  const telegram = makeTelegram();
  const server = createServer(db, telegram, serverOptions).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({ db, telegram, baseUrl });
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

const json = (method, body, headers) => ({
  method,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

test('management APIs are open locally and require a provisioned user in production', async () => {
  await withServer(async ({ baseUrl }) => {
    assert.equal((await fetch(`${baseUrl}/api/slots`)).status, 200);
  });
  await withServer(async ({ baseUrl }) => {
    // Unprovisioned (or absent) identity is refused -- the allow-list, not the
    // Supabase token, is what grants access.
    assert.equal((await fetch(`${baseUrl}/api/slots`)).status, 401);
    const ok = await fetch(`${baseUrl}/api/slots`, { headers: { Authorization: 'Bearer valid' } });
    assert.equal(ok.status, 200);
  }, { requireAdminAuth: true, verifyUser: async (req) =>
    req.headers.authorization === 'Bearer valid'
      ? { id: 'user-1', telegram_user_id: '1001', role: 'user', bot_id: null }
      : null });
});

test('admin-only routes reject a provisioned non-admin', async () => {
  await withServer(async ({ baseUrl }) => {
    const asUser = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: 'Bearer user' },
    });
    assert.equal(asUser.status, 403);
  }, { requireAdminAuth: true, verifyUser: async (req) =>
    req.headers.authorization === 'Bearer user'
      ? { id: 'user-1', telegram_user_id: '1001', role: 'user', bot_id: null }
      : null });
});

test('local read-only group refresh returns saved groups without Telegram checks or writes', async () => {
  await withServer(async ({ db, telegram, baseUrl }) => {
    await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: -1100, group_name: 'Saved group', service: null, bot_id: 'bot-a',
    });
    const saved = await db.listTelegramGroups({ botId: 'bot-a' });
    let telegramCalls = 0;
    let writes = 0;
    telegram.getMe = async () => { telegramCalls += 1; return { id: 101 }; };
    telegram.call = async () => { telegramCalls += 1; return { status: 'left' }; };
    db.setTelegramGroupEnabledByChatAndBot = async () => {
      writes += 1;
      throw new Error('cannot execute UPDATE in a read-only transaction');
    };
    const response = await fetch(`${baseUrl}/api/telegram-groups?bot_id=bot-a&refresh=1`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), saved);
    assert.equal(telegramCalls, 0);
    assert.equal(writes, 0);
  }, {
    localReadOnly: true,
    requireAdminAuth: true,
    verifyUser: async () => ({ id: 'local-admin', role: 'admin', bot_id: null }),
  });
});

test('local read-only mode rejects cron GET, HEAD, and OPTIONS before scheduler work', async () => {
  const work = [];
  const fake = (label) => new Proxy({}, {
    get(_target, method) {
      return async () => { work.push(`${label}.${String(method)}`); return []; };
    },
  });
  const server = createServer(fake('db'), fake('telegram'), {
    localReadOnly: true,
    appUrl: 'https://example.test',
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    for (const path of ['scheduler', 'weekly', 'confirmations']) {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        const response = await fetch(`${baseUrl}/api/cron/${path}`, { method });
        assert.equal(response.status, 403, `${method} ${path} must be blocked`);
      }
    }
    assert.deepEqual(work, [], 'no repository or Telegram call may run');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('admin can restore enabled dedicated-bot webhooks without exposing bot tokens', async () => {
  const webhookCalls = [];
  const db = {
    async listBots() {
      return [
        { id: 'active-bot', enabled: true },
        { id: 'disabled-bot', enabled: false },
      ];
    },
    async getBot(id) {
      return id === 'active-bot'
        ? { id, enabled: true, webhook_secret: 'active-secret' }
        : { id, enabled: false, webhook_secret: 'disabled-secret' };
    },
  };
  const telegram = {
    async setWebhook(id, url, secret) {
      webhookCalls.push({ id, url, secret });
    },
  };
  const server = createServer(db, telegram, {
    appUrl: 'https://example.test/',
    requireAdminAuth: true,
    verifyUser: async (req) => req.headers.authorization === 'Bearer admin'
      ? { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }
      : req.headers.authorization === 'Bearer user'
        ? { id: 'user-1', telegram_user_id: '1001', role: 'user', bot_id: null }
        : null,
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const rejected = await fetch(`${baseUrl}/api/admin/bots/webhooks/restore`, {
      method: 'POST', headers: { Authorization: 'Bearer user' },
    });
    assert.equal(rejected.status, 403);

    const response = await fetch(`${baseUrl}/api/admin/bots/webhooks/restore`, {
      method: 'POST', headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      restored: [{ id: 'active-bot', url: 'https://example.test/api/telegram/active-bot' }],
      failures: [],
    });
    assert.deepEqual(webhookCalls, [{
      id: 'active-bot',
      url: 'https://example.test/api/telegram/active-bot',
      secret: 'active-secret',
    }]);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('production scheduler repairs a dedicated bot webhook that no longer points to production', async () => {
  const calls = [];
  const db = {
    async listBots() { return [{ id: 'wheelchair-bot', enabled: true }]; },
    async getBot() { return { id: 'wheelchair-bot', enabled: true, webhook_secret: 'secret' }; },
  };
  const telegram = {
    async getWebhookInfo() { return { url: 'https://local-tunnel.test/api/telegram/wheelchair-bot' }; },
    async setWebhook(...args) { calls.push(args); },
  };
  const server = createServer(db, telegram, { appUrl: 'https://gtrsg-poll-bot.vercel.app' }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cron/scheduler`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.webhooks, { restored: ['wheelchair-bot'], failures: [] });
    assert.deepEqual(calls, [[
      'wheelchair-bot',
      'https://gtrsg-poll-bot.vercel.app/api/telegram/wheelchair-bot',
      'secret',
    ]]);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('scheduler automatically retires stale memberships for both bots sharing a chat', async () => {
  const db = createMemoryDb();
  for (const botId of ['sonia-bot', 'flexi-bot']) {
    await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: -1900, group_name: 'Gtr Poll', service: null, bot_id: botId,
    });
  }
  const checked = [];
  const telegram = {
    async getMe(botId) { return { id: botId === 'sonia-bot' ? 101 : 202 }; },
    async call(botId, method, params) {
      assert.equal(method, 'getChatMember');
      checked.push([botId, String(params.chat_id)]);
      if (botId === 'sonia-bot') return { status: 'left' };
      const error = new Error('bot was kicked');
      error.telegramCode = 403;
      throw error;
    },
  };
  const server = createServer(db, telegram).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/cron/scheduler`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).memberships.retired, 2);
    assert.deepEqual(checked.sort(), [['flexi-bot', '-1900'], ['sonia-bot', '-1900']]);
    assert.deepEqual(await db.listTelegramGroups(), []);
    assert.equal((await (await fetch(url)).json()).memberships.retired, 0);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('admin webhook restoration reports a partial Telegram failure without hiding restored bots', async () => {
  const db = {
    async listBots() {
      return [
        { id: 'working-bot', enabled: true },
        { id: 'failed-bot', enabled: true },
      ];
    },
    async getBot(id) {
      return {
        id,
        enabled: true,
        webhook_secret: id === 'working-bot' ? 'working-secret' : 'failed-secret',
      };
    },
  };
  const telegram = {
    async setWebhook(id) {
      if (id === 'failed-bot') throw new Error('Telegram rejected this token');
    },
  };
  const server = createServer(db, telegram, {
    appUrl: 'https://example.test',
    requireAdminAuth: true,
    verifyUser: async () => ({ id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }),
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/admin/bots/webhooks/restore`, { method: 'POST' });
    assert.equal(response.status, 207);
    assert.deepEqual(await response.json(), {
      restored: [{ id: 'working-bot', url: 'https://example.test/api/telegram/working-bot' }],
      failures: [{ id: 'failed-bot', error: 'Telegram rejected this token' }],
    });
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('admin impersonation endpoint issues an effective-user session through the auth service', async () => {
  const calls = [];
  await withServer(async ({ baseUrl }) => {
    const response = await fetch(`${baseUrl}/api/admin/impersonation`, json(
      'POST',
      { user_id: 'target-user' },
      { Authorization: 'Bearer admin' },
    ));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      status: 'impersonating',
      access_token: 'effective-token',
    });
    assert.deepEqual(calls, ['target-user']);
  }, {
    requireAdminAuth: true,
    verifyUser: async (req) =>
      req.headers.authorization === 'Bearer admin'
        ? { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }
        : null,
    startImpersonation: async (req, userId) => {
      assert.equal(req.appUser.role, 'admin');
      calls.push(userId);
      return { status: 'impersonating', access_token: 'effective-token' };
    },
  });
});

test('admin roster refreshes a bound user handle from Telegram', async () => {
  await withServer(async ({ db, baseUrl }) => {
    await db.createAppUser({
      telegram_user_id: '1001',
      telegram_username: 'old_handle',
      telegram_display_name: 'Operations User',
      login_bot_verified_at: new Date().toISOString(),
    });
    const cachedResponse = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(cachedResponse.headers.get('cache-control'), 'no-store');
    assert.equal((await cachedResponse.json())[0].telegram_username, 'old_handle');

    const response = await fetch(`${baseUrl}/api/admin/telegram-identities/refresh`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const [user] = await response.json();
    assert.equal(user.telegram_username, 'current_handle');
    assert.equal(user.telegram_display_name, 'Operations User');
  }, {
    requireAdminAuth: true,
    verifyUser: async (req) =>
      req.headers.authorization === 'Bearer admin'
        ? { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }
        : null,
    syncTelegramUserIdentity: async (user) => ({
      ...user,
      telegram_username: 'current_handle',
    }),
  });
});

test('admin roster treats a private Login_bot chat that has not started as unavailable', async () => {
  await withServer(async ({ db, baseUrl }) => {
    await db.createAppUser({
      telegram_user_id: '1001',
      telegram_username: 'cached_handle',
      telegram_display_name: 'Pending Login Bot User',
      login_bot_verified_at: new Date().toISOString(),
    });
    const response = await fetch(`${baseUrl}/api/admin/telegram-identities/refresh`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(response.status, 200);
    const [user] = await response.json();
    assert.equal(user.telegram_username, 'cached_handle');
    assert.equal(user.sync_unavailable, true);
    assert.equal(Object.hasOwn(user, 'sync_error'), false);
  }, {
    requireAdminAuth: true,
    verifyUser: async (req) =>
      req.headers.authorization === 'Bearer admin'
        ? { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }
        : null,
    syncTelegramUserIdentity: async () => {
      const error = new Error('Telegram getChat failed: 400 Bad Request: chat not found');
      error.telegramCode = 400;
      throw error;
    },
  });
});

test('Telegram OTP endpoints request a code and verify a login session', async () => {
  await withServer(async ({ baseUrl }) => {
    const started = await fetch(`${baseUrl}/api/auth/telegram/otp/request`, json('POST', {
      identifier: '@approved_user',
    }));
    assert.equal(started.status, 202);
    assert.equal((await started.json()).bot_username, 'login_bot');

    const finished = await fetch(`${baseUrl}/api/auth/telegram/otp/verify`, json('POST', {
      challenge_id: 'challenge',
      verifier: 'verifier',
      code: '123456',
    }));
    assert.equal(finished.status, 200);
    const session = await finished.json();
    assert.equal(session.status, 'authenticated');
    assert.equal(session.access_token, 'telegram-session');
  }, {
    requireAdminAuth: true,
    requestTelegramOtp: async (identifier) => {
      assert.equal(identifier, '@approved_user');
      return {
      challenge_id: 'challenge',
      verifier: 'verifier',
      bot_username: 'login_bot',
      setup_url: 'https://t.me/login_bot?start=login_setup',
      };
    },
    verifyTelegramOtp: async (challengeId, verifier, code) => {
      assert.equal(challengeId, 'challenge');
      assert.equal(verifier, 'verifier');
      assert.equal(code, '123456');
      return { status: 'authenticated', access_token: 'telegram-session', expires_at: 123 };
    },
  });
});

test('admin APIs mirror Telegram bot identity and keep it read-only', async () => {
  const previousKey = process.env.BOT_TOKEN_ENC_KEY;
  process.env.BOT_TOKEN_ENC_KEY = crypto.randomBytes(32).toString('base64');
  const db = createMemoryDb();
  const webhooks = [];
  const remoteNames = new Map();
  const remoteHandles = new Map();
  const setNameCalls = [];
  const deletedWebhooks = [];
  const telegram = {
    async setWebhook(botId, url, secret) {
      webhooks.push({ botId, url, secret });
      return true;
    },
    async getMe(botId) {
      return {
        id: 9001,
        username: remoteHandles.get(botId) || `${botId}_username`,
        first_name: 'Tenant Bot',
      };
    },
    async getMyName(botId) {
      return { name: remoteNames.get(botId) || `${botId} display` };
    },
    async setMyName(botId, name) {
      setNameCalls.push({ botId, name });
      return true;
    },
  };
  const server = createServer(db, telegram, {
    requireAdminAuth: true,
    appUrl: 'https://example.test',
    verifyUser: async (req) =>
      req.headers.authorization === 'Bearer admin'
        ? { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }
        : null,
    createTelegramClientForToken: (token) => ({
      async getMe() {
        if (token === 'invalid-token') {
          const error = new Error('Telegram getMe failed: 401 Unauthorized');
          error.telegramCode = 401;
          throw error;
        }
        if (token === 'webhook-failure-token') {
          return { id: 789, username: 'rollback_bot', first_name: 'Rollback Bot' };
        }
        if (token === 'replacement-token') {
          return { id: 456, username: 'replacement_bot', first_name: 'Replacement Bot' };
        }
        if (token === 'assigned-later-token') {
          return { id: 234, username: 'assigned_later_bot', first_name: 'Assigned Later Bot' };
        }
        return { id: 123, username: 'new_user_bot', first_name: 'New User Bot' };
      },
      async getMyName() {
        if (token === 'webhook-failure-token') return { name: 'Rollback Bot' };
        if (token === 'replacement-token') return { name: 'Replacement Bot' };
        if (token === 'assigned-later-token') return { name: 'Assigned Later Bot' };
        return { name: 'New User Bot' };
      },
      async setWebhook(botId, url, secret) {
        if (token === 'webhook-failure-token') throw new Error('Webhook registration failed');
        webhooks.push({ botId, url, secret, token });
        return true;
      },
      async deleteWebhook() {
        deletedWebhooks.push(token);
        return true;
      },
    }),
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const headers = { Authorization: 'Bearer admin' };
    const invalidInspection = await fetch(`${baseUrl}/api/admin/bots/inspect-token`, json('POST', {
      bot_token: 'invalid-token',
    }, headers));
    assert.equal(invalidInspection.status, 400);
    assert.match((await invalidInspection.json()).error, /Telegram rejected this BotFather token/);

    const inspected = await fetch(`${baseUrl}/api/admin/bots/inspect-token`, json('POST', {
      bot_token: 'fake-token',
    }, headers));
    assert.equal(inspected.status, 200);
    assert.deepEqual(await inspected.json(), {
      bot_name: 'New User Bot',
      telegram_username: 'new_user_bot',
      telegram_bot_id: '123',
      already_assigned: false,
      assigned_to: null,
    });
    assert.equal((await db.listBots()).length, 0);
    assert.equal(webhooks.length, 0);

    const failedProvision = await fetch(`${baseUrl}/api/admin/users`, json('POST', {
      telegram_username: 'rollback_user',
      telegram_display_name: 'Rollback User',
      role: 'user',
      bot_token: 'webhook-failure-token',
    }, headers));
    assert.equal(failedProvision.status, 500);
    assert.equal((await db.listBots()).length, 0);
    assert.equal((await db.listAppUsers()).length, 0);
    assert.deepEqual(deletedWebhooks, ['webhook-failure-token']);

    const created = await fetch(`${baseUrl}/api/admin/users`, json('POST', {
      telegram_username: 'new_user',
      telegram_display_name: 'New User',
      email: 'ignored@example.com',
      role: 'user',
      bot_token: 'fake-token',
    }, headers));
    assert.equal(created.status, 201);
    const body = await created.json();
    assert.equal(body.telegram_user_id, null);
    assert.equal(body.telegram_username, 'new_user');
    assert.equal(body.role, 'user');
    assert.equal(Object.hasOwn(body, 'email'), false);
    assert.ok(body.bot_id);
    assert.equal(body.bot.bot_name, 'New User Bot');
    assert.equal(body.bot.telegram_username, 'new_user_bot');
    assert.equal(body.bot.telegram_bot_id, '123');
    assert.equal(webhooks.length, 1);
    assert.equal(webhooks[0].botId, 'BOT');
    assert.equal(webhooks[0].token, 'fake-token');
    assert.match(webhooks[0].url, new RegExp(`/api/telegram/${body.bot_id}$`));

    const assignedInspection = await fetch(`${baseUrl}/api/admin/bots/inspect-token`, json('POST', {
      bot_token: 'fake-token',
    }, headers));
    assert.equal(assignedInspection.status, 200);
    assert.deepEqual(await assignedInspection.json(), {
      bot_name: 'New User Bot',
      telegram_username: 'new_user_bot',
      telegram_bot_id: '123',
      already_assigned: true,
      assigned_to: 'New User',
    });

    remoteNames.set(body.bot_id, 'Telegram Managed Name');
    remoteHandles.set(body.bot_id, 'telegram_managed_bot');
    const listed = await fetch(`${baseUrl}/api/admin/telegram-identities/refresh`, {
      method: 'POST',
      headers,
    });
    assert.equal(listed.status, 200);
    const users = await listed.json();
    assert.equal(users[0].telegram_username, 'new_user');
    assert.equal(users[0].bot.bot_name, 'Telegram Managed Name');
    assert.equal(users[0].bot.telegram_username, 'telegram_managed_bot');
    assert.equal(Object.hasOwn(users[0], 'email'), false);
    assert.equal(Object.hasOwn(users[0], 'profile_photo_data'), false);

    const editedRes = await fetch(`${baseUrl}/api/admin/users/${body.id}`, json('PATCH', {
      telegram_display_name: 'Edited User',
      role: 'admin',
      enabled: false,
    }, headers));
    assert.equal(editedRes.status, 200);
    const edited = await editedRes.json();
    assert.equal(edited.telegram_user_id, null);
    assert.equal(edited.telegram_username, 'new_user');
    assert.equal(edited.telegram_display_name, 'Edited User');
    assert.equal(edited.role, 'admin');
    assert.equal(edited.enabled, false);
    assert.equal(edited.bot.bot_name, 'Telegram Managed Name');

    const userHandleRes = await fetch(`${baseUrl}/api/admin/users/${body.id}`, json('PATCH', {
      telegram_username: 'edited_user',
    }, headers));
    assert.equal(userHandleRes.status, 400);

    const userRenameRes = await fetch(`${baseUrl}/api/admin/users/${body.id}`, json('PATCH', {
      bot_name: 'Website Rename',
    }, headers));
    assert.equal(userRenameRes.status, 400);

    const botRenameRes = await fetch(`${baseUrl}/api/admin/bots/${body.bot_id}`, json('PATCH', {
      bot_name: 'Website Rename',
    }, headers));
    assert.equal(botRenameRes.status, 405);
    assert.deepEqual(setNameCalls, []);

    remoteNames.set(body.bot_id, 'Changed In Telegram');
    remoteHandles.set(body.bot_id, 'changed_in_telegram');
    const refreshed = await fetch(`${baseUrl}/api/admin/telegram-identities/refresh`, {
      method: 'POST',
      headers,
    });
    const refreshedUsers = await refreshed.json();
    assert.equal(refreshedUsers[0].telegram_username, 'new_user');
    assert.equal(refreshedUsers[0].bot.bot_name, 'Changed In Telegram');
    assert.equal(refreshedUsers[0].bot.telegram_username, 'changed_in_telegram');

    const unassignedRes = await fetch(`${baseUrl}/api/admin/users`, json('POST', {
      telegram_username: 'unassigned_user',
      telegram_display_name: 'Unassigned User',
      role: 'user',
    }, headers));
    assert.equal(unassignedRes.status, 201);
    const unassigned = await unassignedRes.json();
    assert.equal(unassigned.bot_id, null);
    assert.equal(webhooks.length, 1);

    const assignedRes = await fetch(`${baseUrl}/api/admin/users/${unassigned.id}`, json('PATCH', {
      bot_token: 'assigned-later-token',
    }, headers));
    assert.equal(assignedRes.status, 200);
    const assigned = await assignedRes.json();
    assert.ok(assigned.bot_id);
    assert.equal(assigned.bot.telegram_username, 'assigned_later_bot');
    assert.equal(webhooks.length, 2);
    assert.equal(webhooks.at(-1).botId, 'BOT');
    assert.equal(webhooks.at(-1).token, 'assigned-later-token');

    const previousBotId = assigned.bot_id;
    const previousGroupId = await db.createTelegramGroup({
      telegram_chat_id: '-100999',
      group_name: 'Previous Bot Group',
      bot_id: previousBotId,
      bot_ref: previousBotId,
    });
    const replacedRes = await fetch(`${baseUrl}/api/admin/users/${unassigned.id}`, json('PATCH', {
      bot_token: 'replacement-token',
    }, headers));
    assert.equal(replacedRes.status, 200);
    const replaced = await replacedRes.json();
    assert.notEqual(replaced.bot_id, previousBotId);
    assert.equal(replaced.bot.telegram_username, 'replacement_bot');
    assert.equal((await db.getBot(previousBotId)).enabled, false);
    assert.equal((await db.getTelegramGroup(previousGroupId)).enabled, false);
    assert.deepEqual(deletedWebhooks, ['webhook-failure-token', 'assigned-later-token']);
    assert.equal(webhooks.length, 3);

    const duplicateRes = await fetch(`${baseUrl}/api/admin/users/${unassigned.id}`, json('PATCH', {
      bot_token: 'replacement-token',
    }, headers));
    assert.equal(duplicateRes.status, 409);
    assert.match((await duplicateRes.json()).error, /already assigned in the application/);

    // The previous (assigned-later) bot was disabled by the replace and is now
    // unowned. Its token must be assignable to a different user by reusing the
    // orphaned bot row instead of colliding on the unique Telegram bot id.
    const reuseInspection = await fetch(`${baseUrl}/api/admin/bots/inspect-token`, json('POST', {
      bot_token: 'assigned-later-token',
    }, headers));
    assert.equal((await reuseInspection.json()).already_assigned, false);

    const reuseRes = await fetch(`${baseUrl}/api/admin/users`, json('POST', {
      telegram_username: 'reuse_user',
      telegram_display_name: 'Reuse User',
      role: 'user',
      bot_token: 'assigned-later-token',
    }, headers));
    assert.equal(reuseRes.status, 201);
    const reuseUser = await reuseRes.json();
    assert.ok(reuseUser.bot_id);
    assert.equal(reuseUser.bot.telegram_username, 'assigned_later_bot');
    assert.equal((await db.getBot(reuseUser.bot_id)).enabled, true);

    // Remove bot: unassigns and frees it, leaving the user with no bot.
    const removeRes = await fetch(`${baseUrl}/api/admin/users/${reuseUser.id}`, json('PATCH', {
      remove_bot: true,
    }, headers));
    assert.equal(removeRes.status, 200);
    const removed = await removeRes.json();
    assert.equal(removed.bot_id, null);
    assert.equal(removed.bot, null);
    assert.equal(removed.bot_removed, true);

    // After removal the same bot can be assigned to yet another user.
    const rehomeRes = await fetch(`${baseUrl}/api/admin/users`, json('POST', {
      telegram_username: 'rehome_user',
      telegram_display_name: 'Rehome User',
      role: 'user',
      bot_token: 'assigned-later-token',
    }, headers));
    assert.equal(rehomeRes.status, 201);
    assert.ok((await rehomeRes.json()).bot_id);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    if (previousKey === undefined) delete process.env.BOT_TOKEN_ENC_KEY;
    else process.env.BOT_TOKEN_ENC_KEY = previousKey;
  }
});

test('weekly template rehearsal API queues the actual future batch for the saved release time', async () => {
  const groupId = '11111111-1111-4111-8111-111111111111';
  const scheduleId = '22222222-2222-4222-8222-222222222222';
  const created = [];
  const prepared = [];
  const claims = new Map();
  const db = {
    async getTelegramGroup(id) {
      return id === groupId ? {
        id: groupId,
        telegram_chat_id: '-1001',
        group_name: 'PSA group',
        service: 'PSA',
        bot_id: 'PSA',
        enabled: true,
      } : null;
    },
    async getWeeklySchedule(id) {
      return id === scheduleId ? {
        id: scheduleId,
        telegram_group_id: groupId,
        poll_release_day_of_week: 3,
        poll_release_time: '17:00',
        confirmation_day_of_week: 5,
        confirmation_time: '12:00',
        gap_weeks: 0,
        timezone: 'Asia/Singapore',
        enabled: true,
        shifts: [{ label: '0730-1500', start_time: '07:30', end_time: '15:00', capacity: 2 }],
      } : null;
    },
    async isPollDateExcluded() { return false; },
    async getActivePollForDate() { return null; },
    async createScheduledEvent(payload) {
      const id = `poll-${created.length + 1}`;
      created.push(payload);
      claims.set(id, {
        id,
        claim_token: `claim-${created.length}`,
        service: 'PSA',
        telegram_chat_id: '-1001',
        poll_question: payload.poll_question,
        poll_options: payload.shifts.map((shift) => shift.label),
      });
      return id;
    },
    async prepareTemplateRehearsal(value) { prepared.push(value); },
    async claimSpecificPoll(id) { return claims.get(id); },
    async completePollSend() { return true; },
    async failPollSend() { throw new Error('unexpected failure'); },
    async listTemplateRehearsalPolls() { return []; },
    async resetTemplateRehearsal() { throw new Error('unexpected reset'); },
  };
  const telegram = makeTelegram();
  const server = createServer(db, telegram, {
    enableLegacyWorkflow: false,
    now: new Date('2026-01-05T00:00:00.000Z'),
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/template-rehearsals`, json('POST', {
      telegram_group_id: groupId,
      weekly_schedule_id: scheduleId,
      clear_after_minutes: 5,
    }));
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.poll_count, 7);
    assert.equal(telegram.polls.length, 0);
    assert.equal(created.length, 7);
    assert.equal(prepared[0].pollIds.length, 7);
    assert.equal(prepared[0].startAt, result.start_at);
    assert.ok(prepared[0].clearAt);
    assert.equal('confirmationAt' in prepared[0], false);
    assert.ok(created.every((payload) => !payload.poll_question.includes('[TEST]')));
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('memory repository rejects duplicate immutable Telegram bot IDs', async () => {
  const db = createMemoryDb();
  await db.createBot({
    bot_name: 'First mapping',
    telegram_bot_id: '9001',
    token_encrypted: 'first',
    webhook_secret: 'first-secret',
  });
  await assert.rejects(
    () => db.createBot({
      bot_name: 'Duplicate mapping',
      telegram_bot_id: '9001',
      token_encrypted: 'second',
      webhook_secret: 'second-secret',
    }),
    (error) =>
      error.code === '23505' && error.constraint === 'bots_telegram_bot_id_key'
  );
});

test('a signed-in user can upload only a bounded profile picture to their own account', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const userId = await db.createAppUser({
      telegram_user_id: '1001',
      telegram_username: 'profile_user',
      telegram_display_name: 'Profile User',
    });
    assert.equal(userId, 'app-user-1');
    const headers = { Authorization: 'Bearer user' };
    const profilePhotoData = `data:image/png;base64,${Buffer.from('small profile image').toString('base64')}`;
    const uploaded = await fetch(`${baseUrl}/api/me/profile-photo`, json('PATCH', {
      profile_photo_data: profilePhotoData,
    }, headers));
    assert.equal(uploaded.status, 200);
    assert.equal((await uploaded.json()).profile_photo_data, profilePhotoData);
    assert.equal((await db.getAppUserByTelegramId('1001')).profile_photo_data, profilePhotoData);

    const deleted = await fetch(`${baseUrl}/api/me/profile-photo`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { deleted: true });
    assert.equal((await db.getAppUserByTelegramId('1001')).profile_photo_data, null);

    const invalid = await fetch(`${baseUrl}/api/me/profile-photo`, json('PATCH', {
      profile_photo_data: 'data:text/html;base64,PGgxPk5vPC9oMT4=',
    }, headers));
    assert.equal(invalid.status, 400);
  }, {
    requireAdminAuth: true,
    verifyUser: async (req) => req.headers.authorization === 'Bearer user'
      ? { id: 'app-user-1', telegram_user_id: '1001', role: 'user', bot_id: null }
      : null,
  });
});

test('a user controls whether deployment sheets appear in their navbar', async () => {
  await withServer(async ({ db, baseUrl }) => {
    await db.createAppUser({
      telegram_user_id: '1001',
      telegram_username: 'deployment_user',
      telegram_display_name: 'Deployment User',
    });
    const headers = { Authorization: 'Bearer user' };
    assert.equal((await db.getAppUserByTelegramId('1001')).deployment_sheets_enabled, false);

    const enabled = await fetch(`${baseUrl}/api/me/deployment-sheets`, json('PATCH', {
      enabled: true,
    }, headers));
    assert.equal(enabled.status, 200);
    assert.deepEqual(await enabled.json(), { deployment_sheets_enabled: true });
    assert.equal((await db.getAppUserByTelegramId('1001')).deployment_sheets_enabled, true);

    const invalid = await fetch(`${baseUrl}/api/me/deployment-sheets`, json('PATCH', {
      enabled: 'yes',
    }, headers));
    assert.equal(invalid.status, 400);
  }, {
    requireAdminAuth: true,
    verifyUser: async (req) => req.headers.authorization === 'Bearer user'
      ? { id: 'app-user-1', telegram_user_id: '1001', role: 'user', bot_id: null }
      : null,
  });
});

test('tenant scoping limits managed groups to the caller bot', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const groupA = await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: -1001,
      group_name: 'User A group',
      service: 'PSA',
      bot_id: 'bot-a',
    });
    const groupB = await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: -1002,
      group_name: 'User B group',
      service: 'WHCL',
      bot_id: 'bot-b',
    });

    const asUser = { Authorization: 'Bearer user-a' };
    const listed = await fetch(`${baseUrl}/api/telegram-groups`, { headers: asUser });
    assert.equal(listed.status, 200);
    assert.deepEqual((await listed.json()).map((group) => group.id), [groupA]);

    const attemptedOverride = await fetch(
      `${baseUrl}/api/telegram-groups?bot_id=bot-b&refresh=1`,
      { headers: asUser },
    );
    assert.equal(attemptedOverride.status, 200);
    assert.deepEqual((await attemptedOverride.json()).map((group) => group.id), [groupA]);

    const hiddenVerify = await fetch(`${baseUrl}/api/telegram-groups/${groupB}/verify`, {
      method: 'POST',
      headers: asUser,
    });
    assert.equal(hiddenVerify.status, 404);

    const hiddenSkipDate = await fetch(`${baseUrl}/api/poll-exclusions`, json('POST', {
      telegram_group_id: groupB,
      event_date: '2026-07-29',
    }, asUser));
    assert.equal(hiddenSkipDate.status, 404);

    const ownSkipDate = await fetch(`${baseUrl}/api/poll-exclusions`, json('POST', {
      telegram_group_id: groupA,
      event_date: '2026-07-29',
    }, asUser));
    assert.equal(ownSkipDate.status, 201);
  }, { requireAdminAuth: true, verifyUser: async (req) =>
    req.headers.authorization === 'Bearer user-a'
      ? { id: 'user-a', telegram_user_id: '1003', role: 'user', bot_id: 'bot-a' }
      : null });
});

test('tenant scoping permits own templates and custom replacements but blocks other bots', async () => {
  const groupA = {
    id: '11111111-1111-4111-8111-111111111111',
    telegram_chat_id: '-1001',
    group_name: 'User A group',
    service: 'WHCL',
    bot_id: 'bot-a',
  };
  const groupB = {
    id: '22222222-2222-4222-8222-222222222222',
    telegram_chat_id: '-1002',
    group_name: 'User B group',
    service: 'WHCL',
    bot_id: 'bot-b',
  };
  const schedules = new Map();
  const deletedPolls = [];
  const createdPolls = [];
  const db = {
    async getTelegramGroup(id) {
      return [groupA, groupB].find((group) => group.id === id) || null;
    },
    async upsertManagedWeeklySchedule(body) {
      const schedule = { id: `${body.telegram_group_id}-schedule`, bot_id: 'bot-a', ...body };
      schedules.set(schedule.id, schedule);
      return schedule;
    },
    async getWeeklySchedule(id) {
      return schedules.get(id) || null;
    },
    async getActivePollForDate(groupId) {
      return groupId === groupA.id
        ? { id: 'default-poll-a', status: 'scheduled', is_custom: false }
        : null;
    },
    async deleteScheduledPoll(id) {
      deletedPolls.push(id);
    },
    async createScheduledEvent(payload) {
      createdPolls.push(payload);
      return 'custom-poll-a';
    },
  };
  const server = createServer(db, makeTelegram(), {
    requireAdminAuth: true,
    verifyUser: async (req) => req.headers.authorization === 'Bearer user-a'
      ? { id: 'user-a', telegram_user_id: '1003', role: 'user', bot_id: 'bot-a' }
      : null,
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer user-a' };
  const template = {
    poll_release_day_of_week: 3,
    poll_release_time: '17:00',
    confirmation_day_of_week: 5,
    confirmation_time: '12:00',
    confirmation_send_type: 'per_event_day',
    confirmation_days_before_event: 1,
    gap_weeks: 1,
    shifts: [{ label: '0800-1700', start_time: '08:00', end_time: '17:00', capacity: 1 }],
  };
  try {
    const ownTemplate = await fetch(`${baseUrl}/api/weekly-schedules`, json('PUT', {
      ...template,
      telegram_group_id: groupA.id,
    }, headers));
    assert.equal(ownTemplate.status, 200);
    const scheduleA = await ownTemplate.json();
    assert.equal(scheduleA.gap_weeks, 1);
    assert.equal(scheduleA.confirmation_send_type, 'per_event_day');
    assert.equal(scheduleA.confirmation_days_before_event, 1);

    const invalidGap = await fetch(`${baseUrl}/api/weekly-schedules`, json('PUT', {
      ...template,
      telegram_group_id: groupA.id,
      gap_weeks: 13,
    }, headers));
    assert.equal(invalidGap.status, 400);

    const foreignTemplate = await fetch(`${baseUrl}/api/weekly-schedules`, json('PUT', {
      ...template,
      telegram_group_id: groupB.id,
    }, headers));
    assert.equal(foreignTemplate.status, 404);

    const customPayload = {
      telegram_group_id: groupA.id,
      weekly_schedule_id: scheduleA.id,
      event_date: '2099-01-05',
      poll_question: 'Custom wheelchair poll',
      confirmation_at: '2099-01-01T12:00',
      is_custom: true,
      shifts: template.shifts,
    };
    const ownCustom = await fetch(`${baseUrl}/api/scheduled-polls`, json('POST', customPayload, headers));
    assert.equal(ownCustom.status, 201);
    assert.deepEqual(deletedPolls, ['default-poll-a']);
    assert.equal(createdPolls[0].telegram_group_id, groupA.id);
    assert.equal(createdPolls[0].is_custom, true);

    const foreignSchedule = { ...template, id: 'foreign-schedule', telegram_group_id: groupB.id, bot_id: 'bot-b' };
    schedules.set(foreignSchedule.id, foreignSchedule);
    const foreignCustom = await fetch(`${baseUrl}/api/scheduled-polls`, json('POST', {
      ...customPayload,
      telegram_group_id: groupB.id,
      weekly_schedule_id: foreignSchedule.id,
    }, headers));
    assert.equal(foreignCustom.status, 404);
    assert.equal(createdPolls.length, 1);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('admins are not filtered by bot tenancy', async () => {
  await withServer(async ({ db, baseUrl }) => {
    await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: -1001,
      group_name: 'User A group',
      service: 'PSA',
      bot_id: 'bot-a',
    });
    await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: -1002,
      group_name: 'User B group',
      service: 'WHCL',
      bot_id: 'bot-b',
    });

    const listed = await fetch(`${baseUrl}/api/telegram-groups`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(listed.status, 200);
    assert.deepEqual((await listed.json()).map((group) => group.group_name).sort(), [
      'User A group',
      'User B group',
    ]);
  }, { requireAdminAuth: true, verifyUser: async (req) =>
    req.headers.authorization === 'Bearer admin'
      ? { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }
      : null });
});

test('admin group refresh scopes to one bot and disables stale memberships', async () => {
  const db = createMemoryDb();
  await db.upsertTelegramGroupFromWebhook({
    telegram_chat_id: -1001,
    group_name: 'Current group',
    service: null,
    bot_id: 'bot-a',
  });
  await db.upsertTelegramGroupFromWebhook({
    telegram_chat_id: -1002,
    group_name: 'Former group',
    service: null,
    bot_id: 'bot-a',
  });
  await db.upsertTelegramGroupFromWebhook({
    telegram_chat_id: -1003,
    group_name: 'Different user group',
    service: null,
    bot_id: 'bot-b',
  });
  const checkedChats = [];
  const telegram = {
    async getMe(botId) {
      assert.equal(botId, 'bot-a');
      return { id: 7001 };
    },
    async call(botId, method, params) {
      assert.equal(botId, 'bot-a');
      assert.equal(method, 'getChatMember');
      assert.equal(params.user_id, 7001);
      checkedChats.push(String(params.chat_id));
      if (String(params.chat_id) === '-1002') {
        const error = new Error('Telegram getChatMember failed: 403 Forbidden: bot was kicked from the supergroup chat');
        error.telegramCode = 403;
        throw error;
      }
      return { status: 'administrator' };
    },
  };
  const server = createServer(db, telegram, {
    requireAdminAuth: true,
    verifyUser: async (req) => req.headers.authorization === 'Bearer admin'
      ? { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null }
      : null,
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/telegram-groups?bot_id=bot-a&refresh=1`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).map((group) => group.group_name), ['Current group']);
    assert.deepEqual(checkedChats.sort(), ['-1001', '-1002']);
    assert.deepEqual(
      (await db.listTelegramGroups({ botId: 'bot-a' })).map((group) => group.group_name),
      ['Current group'],
    );
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('group refresh disables "chat not found" groups and survives other Telegram errors', async () => {
  const db = createMemoryDb();
  for (const [id, name] of [[-2001, 'Current group'], [-2002, 'Never joined'],
    [-2003, 'Telegram hiccup'], [-2004, 'Timed out']]) {
    await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: id, group_name: name, service: null, bot_id: 'bot-a',
    });
  }
  const telegramError = (code, description) => Object.assign(
    new Error(`Telegram getChatMember failed: ${code} ${description}`),
    { telegramCode: code, telegramDescription: description },
  );
  const telegram = {
    async getMe() { return { id: 7001 }; },
    async call(botId, method, params) {
      assert.equal(botId, 'bot-a');
      if (String(params.chat_id) === '-2002') throw telegramError(400, 'Bad Request: chat not found');
      if (String(params.chat_id) === '-2003') throw telegramError(400, 'Bad Request: something else');
      if (String(params.chat_id) === '-2004') throw new DOMException('Telegram timed out', 'TimeoutError');
      return { status: 'member' };
    },
  };
  const users = {
    'Bearer admin': { id: 'admin-1', telegram_user_id: '1002', role: 'admin', bot_id: null },
    'Bearer user': { id: 'user-1', telegram_user_id: '1003', role: 'user', bot_id: 'bot-a' },
  };
  const server = createServer(db, telegram, {
    requireAdminAuth: true,
    verifyUser: async (req) => users[req.headers.authorization] || null,
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    // A normal user's own refresh retires the group their bot cannot reach.
    const own = await fetch(`${baseUrl}/api/telegram-groups?refresh=1`, {
      headers: { Authorization: 'Bearer user' },
    });
    assert.equal(own.status, 200);
    assert.deepEqual(
      (await own.json()).map((group) => group.group_name).sort(),
      ['Current group', 'Telegram hiccup', 'Timed out'],
    );
    // The admin view of the same bot no longer fails with a server error.
    const admin = await fetch(`${baseUrl}/api/telegram-groups?bot_id=bot-a&refresh=1`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(admin.status, 200);
    assert.deepEqual(
      (await db.listTelegramGroups({ botId: 'bot-a' })).map((group) => group.group_name).sort(),
      ['Current group', 'Telegram hiccup', 'Timed out'],
    );
    telegram.getMe = async () => { throw new DOMException('Telegram timed out', 'TimeoutError'); };
    const unavailable = await fetch(`${baseUrl}/api/telegram-groups?refresh=1`, {
      headers: { Authorization: 'Bearer user' },
    });
    assert.equal(unavailable.status, 200);
    assert.deepEqual((await unavailable.json()).map((group) => group.group_name).sort(),
      ['Current group', 'Telegram hiccup', 'Timed out']);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('webhook: bot added to a group captures that service target', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 1,
      my_chat_member: {
        chat: { id: -100123, type: 'supergroup', title: 'GTRSG Wheelchair' },
        new_chat_member: { status: 'member' },
      },
    }));
    assert.equal(res.status, 200);
    const target = await db.getTarget('WHCL');
    assert.equal(target.chat_id, '-100123');
    assert.equal(target.title, 'GTRSG Wheelchair');
    const groups = await db.listTelegramGroups();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].telegram_chat_id, '-100123');
    assert.equal(groups[0].group_name, 'GTRSG Wheelchair');
    assert.equal(groups[0].service, 'WHCL');
    assert.equal(groups[0].bot_id, 'WHCL');
  });
});

test('webhook: bot removed from a group hides that managed group', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const added = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 11,
      my_chat_member: {
        chat: { id: -100123, type: 'supergroup', title: 'Former Wheelchair Group' },
        new_chat_member: { status: 'administrator' },
      },
    }));
    assert.equal(added.status, 200);
    assert.equal((await db.listTelegramGroups()).length, 1);

    const removed = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 12,
      my_chat_member: {
        chat: { id: -100123, type: 'supergroup', title: 'Former Wheelchair Group' },
        new_chat_member: { status: 'left' },
      },
    }));
    assert.equal(removed.status, 200);
    assert.equal(await db.getTarget('WHCL'), null);
    assert.deepEqual(await db.listTelegramGroups(), []);
  });
});

test('webhook: removal service message after my_chat_member keeps the group hidden', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const chat = { id: -100123, type: 'supergroup', title: 'Former Wheelchair Group' };
    await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 21,
      my_chat_member: { chat, new_chat_member: { status: 'administrator' } },
    }));
    await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 22,
      my_chat_member: { chat, new_chat_member: { status: 'left' } },
    }));
    // Telegram follows the removal with "X removed <bot>" as a group message.
    const serviceMessage = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 23,
      message: {
        message_id: 9,
        chat,
        from: { id: 555, first_name: 'Admin' },
        left_chat_member: { id: 8632673727, is_bot: true, first_name: 'Flexi' },
      },
    }));
    assert.equal(serviceMessage.status, 200);
    assert.deepEqual(await db.listTelegramGroups(), []);
  });
});

test('webhook: outgoing migration notice keeps the old row hidden and preserves the new chat', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const oldChat = { id: -100123, type: 'group', title: 'Old group' };
    const newChat = { id: -100999, type: 'supergroup', title: 'Upgraded group' };
    await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: oldChat.id, group_name: oldChat.title, service: 'WHCL', bot_id: 'WHCL',
    });
    await db.setTelegramGroupEnabledByChatAndBot(oldChat.id, 'WHCL', false);
    await db.upsertTelegramGroupFromWebhook({
      telegram_chat_id: oldChat.id, group_name: 'Other bot group', service: 'PSA', bot_id: 'PSA',
    });
    const incoming = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 24,
      message: { message_id: 1, chat: newChat, migrate_from_chat_id: oldChat.id },
    }));
    assert.equal(incoming.status, 200);
    const before = await db.listTelegramGroups();
    assert.ok(before.some((group) => group.bot_id === 'WHCL'
      && group.telegram_chat_id === String(newChat.id)));
    const outgoing = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 25,
      message: { message_id: 10, chat: oldChat, migrate_to_chat_id: newChat.id },
    }));
    assert.equal(outgoing.status, 200);
    assert.deepEqual(await db.listTelegramGroups(), before);
    assert.equal((await db.getTarget('WHCL')).chat_id, String(newChat.id));
    assert.equal((await db.listTelegramGroups({ botId: 'PSA' }))[0].telegram_chat_id,
      String(oldChat.id));
  });
});

test('webhook: service bot group message captures managed group', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/telegram/psa`, json('POST', {
      update_id: 2,
      message: {
        message_id: 1,
        chat: { id: -100456, type: 'supergroup', title: 'New PSA Group' },
        text: '/start@Pax_services_bot',
      },
    }));
    assert.equal(res.status, 200);
    const target = await db.getTarget('PSA');
    assert.equal(target.chat_id, '-100456');
    assert.equal(target.title, 'New PSA Group');
    const groups = await db.listTelegramGroups();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].telegram_chat_id, '-100456');
    assert.equal(groups[0].group_name, 'New PSA Group');
    assert.equal(groups[0].service, 'PSA');
    assert.equal(groups[0].bot_id, 'PSA');
  });
});

test('webhook: one service bot can capture multiple managed groups', async () => {
  await withServer(async ({ db, baseUrl }) => {
    for (const [updateId, chatId, title] of [
      [3, -100456, 'PSA Group A'],
      [4, -100789, 'PSA Group B'],
    ]) {
      const res = await fetch(`${baseUrl}/api/telegram/psa`, json('POST', {
        update_id: updateId,
        message: {
          message_id: 1,
          chat: { id: chatId, type: 'supergroup', title },
          text: 'plain text',
        },
      }));
      assert.equal(res.status, 200);
    }
    const groups = await db.listTelegramGroups();
    assert.equal(groups.length, 2);
    assert.deepEqual(groups.map((group) => group.telegram_chat_id).sort(), ['-100456', '-100789']);
    assert.deepEqual([...new Set(groups.map((group) => group.bot_id))], ['PSA']);
    assert.deepEqual([...new Set(groups.map((group) => group.service))], ['PSA']);
  });
});

test('webhook: primary bot group message captures general managed group', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/telegram/primary`, json('POST', {
      update_id: 3,
      message: {
        message_id: 1,
        chat: { id: -100789, type: 'supergroup', title: 'General Group' },
        text: '/start',
      },
    }));
    assert.equal(res.status, 200);
    const groups = await db.listTelegramGroups();
    assert.equal(groups.length, 1);
    assert.equal(groups[0].telegram_chat_id, '-100789');
    assert.equal(groups[0].group_name, 'General Group');
    assert.equal(groups[0].service, null);
    assert.equal(groups[0].bot_id, 'PRIMARY');
  });
});

test('webhook: dedicated login bot never captures Telegram groups', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const res = await fetch(`${baseUrl}/api/telegram/login`, json('POST', {
      update_id: 5,
      message: {
        message_id: 1,
        chat: { id: -100890, type: 'supergroup', title: 'Must stay unmanaged' },
        text: '/start',
      },
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(await db.listTelegramGroups(), []);
  });
});

test('full flow: link group, send poll, vote, results ranked, confirm', async () => {
  await withServer(async ({ db, telegram, baseUrl }) => {
    // 1. Link the WHCL bot's group.
    await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 10,
      my_chat_member: { chat: { id: -100999, type: 'group', title: 'G' }, new_chat_member: { status: 'administrator' } },
    }));

    // 2. Admin adds slots (2-slot option) and sends the poll.
    await fetch(`${baseUrl}/api/slots`, json('POST', { slot_date: '2099-08-25', time_start: '17:00', time_end: '22:00', slot_count: 2, service: 'WHCL' }));
    const trig = await fetch(`${baseUrl}/api/trigger-now`, json('POST', { service: 'WHCL' }));
    assert.equal((await trig.json()).sent, 1);
    assert.equal(telegram.polls[0].chatId, '-100999');
    const providerPollId = 'TG-1';

    // 3. Three people vote for 1700-2200 (capacity 2) -> 3rd is waitlisted.
    for (const [index, [id, name]] of [['1', 'Alice'], ['2', 'Bob'], ['3', 'Carol']].entries()) {
      await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
        update_id: 11 + index,
        poll_answer: { poll_id: providerPollId, user: { id: Number(id), first_name: name }, option_ids: [0] },
      }));
    }

    // 4. Results show all three in arrival order.
    const polls = await (await fetch(`${baseUrl}/api/polls`)).json();
    const opt = polls[0].options.find((o) => o.name === '1700-2200');
    assert.deepEqual(opt.voters.map((v) => v.name), ['Alice', 'Bob', 'Carol']);
    assert.equal(opt.capacity, 2);
    assert.equal(polls[0].filled_slots, 2);

    // 5. Confirm -> message tags only the first two (FCFS).
    const conf = await fetch(`${baseUrl}/api/polls/${polls[0].id}/confirm`, json('POST', {}));
    assert.equal(conf.status, 200);
    assert.equal(telegram.messages.length, 1);
    const html = telegram.messages[0].html;
    assert.match(html, /Alice/);
    assert.match(html, /Bob/);
    assert.doesNotMatch(html, /Carol/);
  });
});

test('webhook: a retracted vote is removed from results', async () => {
  await withServer(async ({ baseUrl }) => {
    await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 20,
      my_chat_member: { chat: { id: -1, type: 'group', title: 'G' }, new_chat_member: { status: 'member' } },
    }));
    await fetch(`${baseUrl}/api/slots`, json('POST', { slot_date: '2026-07-19', time_start: '17:00', time_end: '22:00', slot_count: 1, service: 'WHCL' }));
    await fetch(`${baseUrl}/api/trigger-now`, json('POST', { service: 'WHCL' }));

    await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 21,
      poll_answer: { poll_id: 'TG-1', user: { id: 7, first_name: 'Dan' }, option_ids: [0] },
    }));
    let polls = await (await fetch(`${baseUrl}/api/polls`)).json();
    assert.equal(polls[0].options.find((o) => o.name === '1700-2200').voters.length, 1);

    // Empty option_ids = retraction.
    await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 22,
      poll_answer: { poll_id: 'TG-1', user: { id: 7, first_name: 'Dan' }, option_ids: [] },
    }));
    polls = await (await fetch(`${baseUrl}/api/polls`)).json();
    assert.equal(polls[0].options.find((o) => o.name === '1700-2200').voters.length, 0);
  });
});

test('webhook rejects a wrong secret token when configured', async () => {
  await withServer(async ({ baseUrl }) => {
    const bad = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', { update_id: 30, my_chat_member: {} }, { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' }));
    assert.equal(bad.status, 401);
    const good = await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', {
      update_id: 31,
      my_chat_member: { chat: { id: -5, type: 'group', title: 'G' }, new_chat_member: { status: 'member' } },
    }, { 'X-Telegram-Bot-Api-Secret-Token': 'sec' }));
    assert.equal(good.status, 200);
  }, { telegramWebhookSecret: 'sec' });
});

test('webhook: per-user bot route validates its own secret and captures the group for that bot', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const botId = await db.createBot({
      bot_name: 'User bot',
      telegram_username: 'user_test_bot',
      telegram_bot_id: 12345,
      token_encrypted: 'encrypted',
      webhook_secret: 'bot-secret',
    });

    const wrong = await fetch(`${baseUrl}/api/telegram/${botId}`, json('POST', {
      update_id: 32,
      my_chat_member: {
        chat: { id: -100321, type: 'supergroup', title: 'Tenant Group' },
        new_chat_member: { status: 'member' },
      },
    }, { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' }));
    assert.equal(wrong.status, 401);

    const good = await fetch(`${baseUrl}/api/telegram/${botId}`, json('POST', {
      update_id: 33,
      my_chat_member: {
        chat: { id: -100321, type: 'supergroup', title: 'Tenant Group' },
        new_chat_member: { status: 'member' },
      },
    }, { 'X-Telegram-Bot-Api-Secret-Token': 'bot-secret' }));
    assert.equal(good.status, 200);

    const groups = await db.listTelegramGroups({ botId });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].telegram_chat_id, '-100321');
    assert.equal(groups[0].group_name, 'Tenant Group');
    assert.equal(groups[0].bot_id, botId);
    assert.equal(groups[0].bot_ref, botId);
    assert.equal(groups[0].service, null);
  });
});

test('verify group prefers WHCL service over stale PRIMARY bot_id', async () => {
  let verifiedService = null;
  let verificationDelivery = null;
  const db = {
    async getTelegramGroup() {
      return {
        id: 'group-1',
        telegram_chat_id: '-100123',
        group_name: 'Wheelchair group',
        service: 'WHCL',
        bot_id: 'PRIMARY',
        enabled: true,
      };
    },
  };
  const telegram = {
    async getMe(service) {
      verifiedService = service;
      return { id: 99 };
    },
    async call(service, method, params) {
      assert.equal(service, 'WHCL');
      assert.equal(method, 'getChatMember');
      assert.deepEqual(params, { chat_id: '-100123', user_id: 99 });
      return { status: 'administrator', can_post_messages: true };
    },
    async sendMessage(service, chatId, html) {
      assert.equal(service, 'WHCL');
      verificationDelivery = { chatId, html };
      return { message_id: 51 };
    },
  };
  const server = createServer(db, telegram, { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/telegram-groups/group-1/verify`, { method: 'POST' });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.present, true);
    assert.equal(body.can_post_messages, true);
    assert.equal(body.message_sent, true);
    assert.equal(body.message_id, 51);
    assert.equal(body.group_name, 'Wheelchair group');
    assert.equal(verifiedService, 'WHCL');
    assert.equal(verificationDelivery.chatId, '-100123');
    assert.match(verificationDelivery.html, /Wheelchair group/);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('scheduled polls can be cleared in bulk', async () => {
  let cleared = false;
  let filteredIds = null;
  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  const db = {
    async deleteAllScheduledPolls() {
      cleared = true;
      return [{ id: id1 }, { id: id2 }];
    },
    async deleteScheduledPollsByIds(ids) {
      filteredIds = ids;
      return ids.map((id) => ({ id }));
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/scheduled-polls`, { method: 'DELETE' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { deleted: 2, ids: [id1, id2] });
    assert.equal(cleared, true);

    const filtered = await fetch(`${baseUrl}/api/scheduled-polls`, json('DELETE', { ids: [id2] }));
    assert.equal(filtered.status, 200);
    assert.deepEqual(await filtered.json(), { deleted: 1, ids: [id2] });
    assert.deepEqual(filteredIds, [id2]);

    const invalid = await fetch(`${baseUrl}/api/scheduled-polls`, json('DELETE', { ids: ['not-a-uuid'] }));
    assert.equal(invalid.status, 400);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('scheduled poll bulk clear requires the configured clear password', async () => {
  let deleted = false;
  const id = '11111111-1111-4111-8111-111111111111';
  const db = {
    async deleteAllScheduledPolls() {
      deleted = true;
      return [{ id }];
    },
  };
  const server = createServer(db, makeTelegram(), {
    enableLegacyWorkflow: false,
    clearPollsPassword: 'secret-pass',
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${baseUrl}/api/scheduled-polls`, json('DELETE', { clear_password: 'wrong' }));
    assert.equal(denied.status, 403);
    assert.equal(deleted, false);

    const allowed = await fetch(`${baseUrl}/api/scheduled-polls`, json('DELETE', { clear_password: 'secret-pass' }));
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { deleted: 1, ids: [id] });
    assert.equal(deleted, true);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('tenant scoping blocks non-admin scheduled poll bulk deletion outside their bot', async () => {
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  let deleted = false;
  const db = {
    async deleteAllScheduledPolls() {
      deleted = true;
      return [];
    },
    async deleteScheduledPollsByIds() {
      deleted = true;
      return [];
    },
    async getScheduledPollDetails(id) {
      return {
        poll: {
          id,
          telegram_group_id: id === idA ? 'group-a' : 'group-b',
        },
      };
    },
    async getTelegramGroup(id) {
      if (id === 'group-a') return { id, bot_id: 'bot-a' };
      if (id === 'group-b') return { id, bot_id: 'bot-b' };
      return null;
    },
  };
  const server = createServer(db, makeTelegram(), {
    enableLegacyWorkflow: false,
    requireAdminAuth: true,
    verifyUser: async (req) =>
      req.headers.authorization === 'Bearer user-a'
        ? { id: 'user-a', telegram_user_id: '1003', role: 'user', bot_id: 'bot-a' }
        : null,
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const headers = { Authorization: 'Bearer user-a' };
    const clearAll = await fetch(`${baseUrl}/api/scheduled-polls`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(clearAll.status, 403);

    const outside = await fetch(`${baseUrl}/api/scheduled-polls`, json('DELETE', { ids: [idB] }, headers));
    assert.equal(outside.status, 404);

    const own = await fetch(`${baseUrl}/api/scheduled-polls`, json('DELETE', { ids: [idA] }, headers));
    assert.equal(own.status, 200);
    assert.equal(deleted, true);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('poll release exclusions can be added, listed, and removed', async () => {
  const exclusions = [];
  const db = {
    async getTelegramGroup(id) {
      return id === 'group-1' ? { id } : null;
    },
    async listPollExclusions(groupId) {
      return exclusions.filter((item) => !groupId || item.telegram_group_id === groupId);
    },
    async upsertPollExclusion(value) {
      const row = { id: 'exclusion-1', ...value, removed_unsent_polls: 1, active_poll_status: null };
      exclusions.push(row);
      return row;
    },
    async deletePollExclusion(id) {
      const index = exclusions.findIndex((item) => item.id === id);
      return index === -1 ? null : exclusions.splice(index, 1)[0];
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const invalid = await fetch(`${baseUrl}/api/poll-exclusions`, json('POST', {
      telegram_group_id: 'group-1', event_date: '2026-02-30',
    }));
    assert.equal(invalid.status, 400);

    const created = await fetch(`${baseUrl}/api/poll-exclusions`, json('POST', {
      telegram_group_id: 'group-1', event_date: '2026-07-29',
    }));
    assert.equal(created.status, 201);
    assert.equal((await created.json()).removed_unsent_polls, 1);

    const listed = await fetch(`${baseUrl}/api/poll-exclusions?telegram_group_id=group-1`);
    assert.equal(listed.status, 200);
    assert.equal((await listed.json())[0].event_date, '2026-07-29');

    const removed = await fetch(`${baseUrl}/api/poll-exclusions/exclusion-1`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { deleted: 'exclusion-1' });
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('single scheduled poll removal requires the configured clear password', async () => {
  let deleted = false;
  const db = {
    async deleteScheduledPoll(id) {
      deleted = true;
      return { id };
    },
  };
  const server = createServer(db, makeTelegram(), {
    enableLegacyWorkflow: false,
    clearPollsPassword: 'secret-pass',
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${baseUrl}/api/scheduled-polls/poll-1`, json('DELETE', {
      clear_password: 'wrong',
    }));
    assert.equal(denied.status, 403);
    assert.equal(deleted, false);

    const allowed = await fetch(`${baseUrl}/api/scheduled-polls/poll-1`, json('DELETE', {
      clear_password: 'secret-pass',
    }));
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), { deleted: 'poll-1' });
    assert.equal(deleted, true);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('admins clear only filtered polls after OTP step-up authentication', async () => {
  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  const admin = { id: 'admin-1', telegram_user_id: '2132609363', role: 'admin' };
  let requestedIdentifier = null;
  let issuedBinding = null;
  let deletedIds = null;
  const db = {
    async deleteScheduledPollsByIds(ids) {
      deletedIds = ids;
      return ids.map((id) => ({ id }));
    },
  };
  const verifyUser = async (req) => {
    const token = req.headers.authorization;
    if (token === 'Bearer admin-session' || token === 'Bearer otp-session') return admin;
    if (token === 'Bearer user-session') {
      return { id: 'user-1', telegram_user_id: '1001', role: 'user' };
    }
    return null;
  };
  const server = createServer(db, makeTelegram(), {
    enableLegacyWorkflow: false,
    requireAdminAuth: true,
    verifyUser,
    async requestTelegramOtp(identifier) {
      requestedIdentifier = identifier;
      return { challenge_id: 'challenge-1', verifier: 'verifier-1', bot_username: 'Login_bot' };
    },
    async verifyTelegramOtp(challengeId, verifier, code) {
      assert.equal(challengeId, 'challenge-1');
      assert.equal(verifier, 'verifier-1');
      assert.equal(code, '123456');
      return { access_token: 'otp-session' };
    },
    issueActionAuthorization(user, action, binding) {
      assert.equal(user.id, admin.id);
      assert.equal(action, 'clear-filtered-polls');
      issuedBinding = binding;
      return { access_token: 'clear-authorization', expires_at: 123 };
    },
    verifyActionAuthorization(token, user, action, binding) {
      return token === 'clear-authorization' && user.id === admin.id &&
        action === 'clear-filtered-polls' && binding === issuedBinding;
    },
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const denied = await fetch(`${baseUrl}/api/admin/scheduled-polls/clear-otp/request`, {
      method: 'POST', headers: { Authorization: 'Bearer user-session' },
    });
    assert.equal(denied.status, 403);

    const requested = await fetch(`${baseUrl}/api/admin/scheduled-polls/clear-otp/request`, {
      method: 'POST', headers: { Authorization: 'Bearer admin-session' },
    });
    assert.equal(requested.status, 202);
    assert.equal(requestedIdentifier, admin.telegram_user_id);

    const verified = await fetch(
      `${baseUrl}/api/admin/scheduled-polls/clear-otp/verify`,
      json('POST', {
        challenge_id: 'challenge-1', verifier: 'verifier-1', code: '123456', poll_ids: [id2, id1],
      }, { Authorization: 'Bearer admin-session' })
    );
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).access_token, 'clear-authorization');

    const mismatched = await fetch(
      `${baseUrl}/api/admin/scheduled-polls/clear-filtered`,
      json('POST', { poll_ids: [id1], authorization_token: 'clear-authorization' },
        { Authorization: 'Bearer admin-session' })
    );
    assert.equal(mismatched.status, 401);
    assert.equal(deletedIds, null);

    const cleared = await fetch(
      `${baseUrl}/api/admin/scheduled-polls/clear-filtered`,
      json('POST', { poll_ids: [id2, id1], authorization_token: 'clear-authorization' },
        { Authorization: 'Bearer admin-session' })
    );
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { deleted: 2, ids: [id1, id2] });
    assert.deepEqual(deletedIds, [id1, id2]);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('weekly Testing mode arms a temporary override without replacing production fields', async () => {
  const groupId = '11111111-1111-4111-8111-111111111111';
  const production = {
    id: '22222222-2222-4222-8222-222222222222',
    telegram_group_id: groupId,
    event_category: null,
    poll_release_day_of_week: 3,
    poll_release_time: '17:00',
    confirmation_day_of_week: 5,
    confirmation_time: '12:00',
    gap_weeks: 0,
    timezone: 'Asia/Singapore',
    enabled: true,
    shifts: [{ label: 'production', start_time: '08:00', end_time: '17:00', capacity: 1 }],
  };
  let armed;
  const db = {
    async getTelegramGroup(id) {
      return id === groupId ? {
        id: groupId, telegram_chat_id: '-1001', group_name: 'Wheelchair group',
        service: 'WHCL', bot_id: 'WHCL', enabled: true,
      } : null;
    },
    async listManagedWeeklySchedules() { return [production]; },
    async upsertManagedWeeklySchedule() { throw new Error('production template must not be overwritten'); },
    async armManagedWeeklyScheduleTest(value, batchId) {
      armed = { value, batchId };
      return { ...production, testing_mode: true, testing_status: 'armed', testing_batch_id: batchId };
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/weekly-schedules`, json('PUT', {
      telegram_group_id: groupId,
      poll_release_day_of_week: 5,
      poll_release_time: '17:00',
      confirmation_day_of_week: 6,
      confirmation_time: '17:10',
      confirmation_send_type: 'per_event_day',
      confirmation_days_before_event: 1,
      gap_weeks: 0,
      testing_mode: true,
      testing_same_day: true,
      shifts: [{ label: 'temporary', start_time: '09:00', end_time: '12:00', capacity: 2 }],
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.testing_mode, true);
    assert.match(armed.batchId, /^[0-9a-f-]{36}$/);
    assert.equal(armed.value.shifts[0].label, 'temporary');
    assert.equal(production.shifts[0].label, 'production');
    assert.ok(result.testing_release_at);
    assert.ok(result.testing_final_confirmation_at);
    assert.equal(
      new Date(result.testing_first_confirmation_at).getTime() -
        new Date(result.testing_release_at).getTime(),
      5 * 60 * 1000
    );
    assert.equal(
      new Date(result.testing_final_confirmation_at).getTime() -
        new Date(result.testing_first_confirmation_at).getTime(),
      30 * 60 * 1000
    );
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('weekly Testing mode can be disarmed only before the batch starts', async () => {
  const groupId = '11111111-1111-4111-8111-111111111111';
  const scheduleId = '22222222-2222-4222-8222-222222222222';
  const batchId = '33333333-3333-4333-8333-333333333333';
  let testingStatus = 'running';
  let cleared = 0;
  const db = {
    async getTelegramGroup(id) {
      return id === groupId ? {
        id: groupId, telegram_chat_id: '-1001', group_name: 'Wheelchair group',
        service: 'WHCL', bot_id: 'WHCL', enabled: true,
      } : null;
    },
    async getWeeklySchedule(id) {
      return id === scheduleId ? {
        id: scheduleId,
        telegram_group_id: groupId,
        testing_mode: true,
        testing_status: testingStatus,
        testing_batch_id: batchId,
      } : null;
    },
    async clearManagedWeeklyScheduleTest(id, batch) {
      cleared += 1;
      assert.equal(id, scheduleId);
      assert.equal(batch, batchId);
      return { id, telegram_group_id: groupId, testing_mode: false, testing_status: 'off' };
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const running = await fetch(
      `${baseUrl}/api/weekly-schedules/${scheduleId}/disarm-testing`,
      { method: 'POST' }
    );
    assert.equal(running.status, 409);
    assert.match((await running.json()).error, /already started/);
    assert.equal(cleared, 0);

    testingStatus = 'armed';
    const armed = await fetch(
      `${baseUrl}/api/weekly-schedules/${scheduleId}/disarm-testing`,
      { method: 'POST' }
    );
    assert.equal(armed.status, 200);
    assert.equal((await armed.json()).testing_mode, false);
    assert.equal(cleared, 1);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('each user can disarm armed Testing for every group owned by their bot', async () => {
  const groupA = '11111111-1111-4111-8111-111111111111';
  const groupB = '22222222-2222-4222-8222-222222222222';
  const scheduleA = '33333333-3333-4333-8333-333333333333';
  const scheduleB = '44444444-4444-4444-8444-444444444444';
  const batchA = '55555555-5555-4555-8555-555555555555';
  const batchB = '66666666-6666-4666-8666-666666666666';
  const groups = new Map([
    [groupA, { id: groupA, bot_id: 'bot-a', enabled: true }],
    [groupB, { id: groupB, bot_id: 'bot-b', enabled: true }],
  ]);
  const schedules = new Map([
    [scheduleA, { id: scheduleA, telegram_group_id: groupA, testing_mode: true, testing_status: 'armed', testing_batch_id: batchA }],
    [scheduleB, { id: scheduleB, telegram_group_id: groupB, testing_mode: true, testing_status: 'armed', testing_batch_id: batchB }],
  ]);
  const cleared = [];
  const db = {
    async getTelegramGroup(id) { return groups.get(id) || null; },
    async getWeeklySchedule(id) { return schedules.get(id) || null; },
    async clearManagedWeeklyScheduleTest(id, batchId) {
      const schedule = schedules.get(id);
      if (!schedule || schedule.testing_batch_id !== batchId || schedule.testing_status !== 'armed') return null;
      const result = { ...schedule, testing_mode: false, testing_status: 'off', testing_batch_id: null };
      schedules.set(id, result);
      cleared.push(id);
      return result;
    },
  };
  const server = createServer(db, makeTelegram(), {
    enableLegacyWorkflow: false,
    requireAdminAuth: true,
    verifyUser: async (req) => {
      if (req.headers.authorization === 'Bearer user-a') {
        return { id: 'user-a', telegram_user_id: '1001', role: 'user', bot_id: 'bot-a' };
      }
      if (req.headers.authorization === 'Bearer user-b') {
        return { id: 'user-b', telegram_user_id: '1002', role: 'user', bot_id: 'bot-b' };
      }
      return null;
    },
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const crossTenant = await fetch(`${baseUrl}/api/weekly-schedules/${scheduleB}/disarm-testing`, {
      method: 'POST', headers: { Authorization: 'Bearer user-a' },
    });
    assert.equal(crossTenant.status, 404);

    const ownA = await fetch(`${baseUrl}/api/weekly-schedules/${scheduleA}/disarm-testing`, {
      method: 'POST', headers: { Authorization: 'Bearer user-a' },
    });
    const ownB = await fetch(`${baseUrl}/api/weekly-schedules/${scheduleB}/disarm-testing`, {
      method: 'POST', headers: { Authorization: 'Bearer user-b' },
    });
    assert.equal(ownA.status, 200);
    assert.equal(ownB.status, 200);
    assert.deepEqual(cleared, [scheduleA, scheduleB]);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('weekly Testing mode overlap guard allows using the saved production release slot', () => {
  const production = {
    poll_release_day_of_week: 5,
    poll_release_time: '11:30',
  };
  const now = new Date('2026-08-14T02:00:00.000Z'); // Friday 10:00 SGT.
  const testingReleaseAt = new Date('2026-08-14T03:30:00.000Z'); // Friday 11:30 SGT.
  const nextProductionRelease = serverPrivate.nextProductionReleaseAfterTestingRelease(
    production,
    now,
    testingReleaseAt
  );
  assert.equal(nextProductionRelease.toISOString(), '2026-08-21T03:30:00.000Z');
});

test('test batch reset clears only website state and preserves its future release', async () => {
  const telegramCalls = [];
  let resetIds;
  const futureRelease = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const db = {
    async getScheduledPollDetails() {
      return { poll: { id: 'poll-1', telegram_group_id: 'group-1' } };
    },
    async getPollResetBatch() {
      return [{
        poll_id: 'poll-1', event_date: '2099-01-12', resolved_release_at: futureRelease,
        service: 'bot-1', telegram_chat_id: '-1001', telegram_message_id: 11,
        confirmation_message_id: 12,
      }];
    },
    async resetPollBatchForProduction(ids) { resetIds = ids; },
  };
  const telegram = {
    async stopPoll(...args) { telegramCalls.push(['stopPoll', ...args]); },
    async deleteMessages(...args) { telegramCalls.push(['deleteMessages', ...args]); return true; },
  };
  const server = createServer(db, telegram, { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/scheduled-polls/poll-1/reset-test-batch`, {
      method: 'POST',
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.poll_count, 1);
    assert.equal(body.actual_release_at, futureRelease);
    assert.deepEqual(telegramCalls, []);
    assert.deepEqual(resetIds, ['poll-1']);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('telegram group delete reports replacement requirement without deleting dependent polls', async () => {
  const db = {
    async deleteTelegramGroup() {
      const error = new Error('Add another enabled group for this service before deleting this group, so existing polls can be moved instead of removed.');
      error.statusCode = 409;
      throw error;
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/telegram-groups/group-1`, { method: 'DELETE' });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /moved instead of removed/);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('test poll creation does not delete an existing scheduled or custom poll for the same date', async () => {
  let deleted = false;
  let createdPayload = null;
  const db = {
    async getActivePollForDate() {
      return {
        id: 'existing-poll',
        status: 'scheduled',
        is_custom: true,
      };
    },
    async deleteScheduledPoll() {
      deleted = true;
    },
    async createScheduledEvent(payload) {
      createdPayload = payload;
      return 'test-poll-id';
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/scheduled-polls`, json('POST', {
      telegram_group_id: '11111111-1111-4111-8111-111111111111',
      event_date: '2026-07-20',
      poll_question: '[TEST] Mon, 20Jul26 - 1 slot for 0800-1700',
      send_immediately: true,
      is_test: true,
      is_custom: false,
      shifts: [{ label: '0800-1700', start_time: '08:00', end_time: '17:00', capacity: 1 }],
    }));
    assert.equal(response.status, 201);
    assert.equal(deleted, false);
    assert.deepEqual(createdPayload.operational_tags, ['test']);
    assert.equal(createdPayload.is_custom, false);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('WHCL template test poll preserves short confirmation delay for near dates', async () => {
  let createdPayload = null;
  const groupId = '11111111-1111-4111-8111-111111111111';
  const scheduleId = '22222222-2222-4222-8222-222222222222';
  const todayInSingapore = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Singapore',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const requestedConfirmation = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const db = {
    async getWeeklySchedule() {
      return {
        id: scheduleId,
        telegram_group_id: groupId,
        enabled: true,
        poll_release_day_of_week: 3,
        poll_release_time: '17:00',
        confirmation_day_of_week: 3,
        confirmation_time: '17:00',
        timezone: 'Asia/Singapore',
      };
    },
    async getTelegramGroup() {
      return {
        id: groupId,
        telegram_chat_id: '-1001',
        group_name: 'Wheelchair',
        service: 'WHCL',
        bot_id: 'WHCL',
        enabled: true,
      };
    },
    async createScheduledEvent(payload) {
      createdPayload = payload;
      return 'test-poll-id';
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/scheduled-polls`, json('POST', {
      telegram_group_id: groupId,
      weekly_schedule_id: scheduleId,
      event_date: todayInSingapore,
      poll_question: '[TEST] Wheelchair test',
      send_immediately: true,
      confirmation_at: requestedConfirmation,
      is_test: true,
      shifts: [{ label: '0800-1700', start_time: '08:00', end_time: '17:00', capacity: 1 }],
    }));
    assert.equal(response.status, 201);
    assert.equal(createdPayload.resolved_confirmation_at, requestedConfirmation);
    assert.deepEqual(createdPayload.operational_tags, ['test']);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('one-off poll preserves custom confirmation and rejects confirmation at release', async () => {
  let createdPayload = null;
  const groupId = '11111111-1111-4111-8111-111111111111';
  const scheduleId = '22222222-2222-4222-8222-222222222222';
  const db = {
    async getWeeklySchedule() {
      return {
        id: scheduleId,
        telegram_group_id: groupId,
        enabled: true,
        poll_release_day_of_week: 3,
        poll_release_time: '17:00',
        confirmation_day_of_week: 5,
        confirmation_time: '12:00',
        timezone: 'Asia/Singapore',
      };
    },
    async getTelegramGroup() {
      return {
        id: groupId,
        telegram_chat_id: '-1001',
        group_name: 'Wheelchair',
        service: 'WHCL',
        bot_id: 'WHCL',
        enabled: true,
      };
    },
    async getActivePollForDate() {
      return null;
    },
    async createScheduledEvent(payload) {
      createdPayload = payload;
      return 'custom-poll-id';
    },
  };
  const server = createServer(db, makeTelegram(), { enableLegacyWorkflow: false }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const payload = {
    telegram_group_id: groupId,
    weekly_schedule_id: scheduleId,
    event_date: '2099-01-05',
    poll_question: 'Mon, 5Jan99 - 1 slot for 0800-1700',
    confirmation_at: '2099-01-01T12:00',
    is_custom: true,
    shifts: [{ label: '0800-1700', start_time: '08:00', end_time: '17:00', capacity: 1 }],
  };
  try {
    const response = await fetch(`${baseUrl}/api/scheduled-polls`, json('POST', payload));
    assert.equal(response.status, 201);
    assert.equal(createdPayload.resolved_release_at, '2098-12-31T09:00:00.000Z');
    assert.equal(createdPayload.resolved_confirmation_at, '2099-01-01T04:00:00.000Z');

    const invalid = await fetch(`${baseUrl}/api/scheduled-polls`, json('POST', {
      ...payload,
      confirmation_at: '2098-12-31T17:00',
    }));
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /Confirmation time must be after release time/);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('duplicate webhook update is processed exactly once', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const body = { update_id: 40, my_chat_member: {
      chat: { id: -40, type: 'group', title: 'First' }, new_chat_member: { status: 'member' },
    } };
    assert.equal((await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', body))).status, 200);
    body.my_chat_member.chat.title = 'Duplicate';
    assert.equal((await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', body))).status, 200);
    assert.equal((await db.getTarget('WHCL')).title, 'First');
  });
});

test('separate bots process matching update IDs and finish only their own receipt', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const id = 501;
    const body = { update_id: id, message: { chat: { id: -55, title: 'Both bots', type: 'group' } } };
    const post = (bot) => fetch(`${baseUrl}/api/telegram/${bot}`, json('POST', body));
    const results = await Promise.all([post('WHCL'), post('PSA')]);
    assert.deepEqual(results.map((response) => response.status), [200, 200]);
    assert.deepEqual((await db.listTelegramGroups()).map((row) => row.bot_id).sort(), ['PSA', 'WHCL']);

    await db.finishWebhookEvent(id, 'WHCL', 'failed', 'temporary group-capture failure');
    body.message.chat.title = 'Retry only on WHCL';
    assert.equal((await post('PSA')).status, 200);
    assert.equal((await post('WHCL')).status, 200);
    assert.equal((await db.getTarget('PSA')).title, 'Both bots');
    assert.equal((await db.getTarget('WHCL')).title, 'Retry only on WHCL');
  });
});

test('a failing group webhook can be redelivered while its first delivery is in progress', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const arrived = Promise.withResolvers();
    const transaction = db.withWebhookTransaction.bind(db);
    let deliveries = 0;
    db.withWebhookTransaction = (...args) => {
      if (++deliveries === 2) arrived.resolve();
      return transaction(...args);
    };
    let attempts = 0;
    const upsert = db.upsertTelegramGroupFromWebhook;
    db.upsertTelegramGroupFromWebhook = async function (group) {
      if (++attempts === 1) {
        started.resolve();
        await release.promise;
        throw new Error('temporary group write failure');
      }
      return upsert.call(this, group);
    };
    const body = { update_id: 502, message: { chat: { id: -57, title: 'Retry me', type: 'group' } } };
    const post = () => fetch(`${baseUrl}/api/telegram/PSA`, json('POST', body));
    const first = post();
    await started.promise;
    const second = post();
    try {
      await arrived.promise;
      assert.equal(await db.getTarget('PSA'), null, 'uncommitted target must remain invisible');
    } finally {
      release.resolve();
    }
    assert.equal((await first).status, 500);
    assert.equal((await second).status, 200);
    assert.equal((await post()).status, 200);
    assert.equal(attempts, 2);
    assert.equal((await db.listTelegramGroups()).length, 1);
  });
});

test('a managed vote database failure reaches Telegram as HTTP 500 and allows redelivery', async () => {
  await withServer(async ({ db, baseUrl }) => {
    const body = {
      update_id: 503,
      poll_answer: { poll_id: 'fixture', user: { id: 9, first_name: 'Voter' }, option_ids: [0] },
    };
    db.getScheduledPollByTelegramId = async () => ({ id: 'test' });
    const saved = [];
    let attempts = 0;
    db.applyScheduledPollResponse = async (vote) => {
      if (++attempts === 1) throw new Error('temporary vote write failure');
      if (saved.length) return false;
      saved.push([vote.botId, vote.updateId]);
      return true;
    };
    const post = () => fetch(`${baseUrl}/api/telegram/PSA`, json('POST', body));
    assert.equal((await post()).status, 500);
    assert.deepEqual(saved, []);
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 200);
    assert.deepEqual(saved, [['PSA', 503]]);
  });
});

test('malformed webhook update is rejected', async () => {
  await withServer(async ({ baseUrl }) => {
    assert.equal((await fetch(`${baseUrl}/api/telegram/whcl`, json('POST', { poll_answer: {} }))).status, 400);
  });
});

test('schedule endpoint stores per-service day/time', async () => {
  await withServer(async ({ baseUrl }) => {
    assert.deepEqual(await (await fetch(`${baseUrl}/api/schedule`)).json(), [
      { service: 'WHCL', day: 3, time: '17:00' },
      { service: 'PSA', day: 3, time: '17:00' },
    ]);
    const put = await fetch(`${baseUrl}/api/schedule`, json('PUT', { service: 'PSA', day: 3, time: '09:30' }));
    assert.deepEqual(await put.json(), { service: 'PSA', day: 3, time: '09:30' });
    assert.deepEqual(await (await fetch(`${baseUrl}/api/schedule`)).json(), [
      { service: 'WHCL', day: 3, time: '17:00' },
      { service: 'PSA', day: 3, time: '09:30' },
    ]);
    assert.equal((await fetch(`${baseUrl}/api/schedule`, json('PUT', { service: 'X', day: 3, time: '09:30' }))).status, 400);
  });
});

test('cron endpoint is guarded by the bearer secret', async () => {
  await withServer(async ({ baseUrl }) => {
    assert.equal((await fetch(`${baseUrl}/api/cron/confirmations`)).status, 401);
    const ok = await fetch(`${baseUrl}/api/cron/confirmations`, { headers: { Authorization: 'Bearer topsecret' } });
    assert.equal(ok.status, 200);
  }, { cronSecret: 'topsecret' });
});

test('deployment sheet exports a tenant-scoped person-by-date roster', async () => {
  const db = {
    async listScheduledPolls() {
      return [
        { event_id: 'e1', telegram_group_id: 'group-A', bot_id: 'bot-A', event_date: '2026-07-20', group_name: 'Alpha Group', confirmation_status: 'sent' },
        { event_id: 'e3', telegram_group_id: 'group-A', bot_id: 'bot-A', event_date: '2026-07-22', group_name: 'Alpha Group', confirmation_status: 'updated' },
        { event_id: 'e2', telegram_group_id: 'group-B', bot_id: 'bot-B', event_date: '2026-07-21', group_name: 'Beta Group', confirmation_status: 'sent' },
      ];
    },
    async getTelegramGroup(id) {
      return id === 'group-A'
        ? { id, bot_id: 'bot-A' }
        : id === 'group-B'
          ? { id, bot_id: 'bot-B' }
          : null;
    },
    async getAllocation(eventId) {
      if (eventId === 'e1') {
        return [
          { shift_id: 's1', label: '0800-1700', display_order: 0, status: 'confirmed', confirmed_position: 1, telegram_user_id: '1', telegram_username: 'alice', display_name: 'Alice' },
          { shift_id: 's1', label: '0800-1700', display_order: 0, status: 'waiting_list', telegram_user_id: '9', telegram_username: 'bob', display_name: 'Bob' },
        ];
      }
      if (eventId === 'e3') {
        return [
          { shift_id: 's3', label: '1030-1830', display_order: 0, status: 'confirmed', confirmed_position: 1, telegram_user_id: '1', telegram_username: 'alice', display_name: 'Alice' },
        ];
      }
      return [
        { shift_id: 's2', label: '0800-1700', display_order: 0, status: 'confirmed', confirmed_position: 1, telegram_user_id: '2', telegram_username: 'carol', display_name: 'Carol, C' },
      ];
    },
  };
  const server = createServer(db, makeTelegram(), {
    enableLegacyWorkflow: false,
    requireAdminAuth: true,
    verifyUser: async (req) =>
      req.headers.authorization === 'Bearer userA'
        ? { id: 'u-A', telegram_user_id: '1', role: 'user', bot_id: 'bot-A', deployment_sheets_enabled: true }
        : req.headers.authorization === 'Bearer admin'
          ? { id: 'u-admin', telegram_user_id: '2', role: 'admin', bot_id: null, deployment_sheets_enabled: true }
          : null,
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    // A non-admin user sees only their own bot; one row per person, one column
    // per date, each cell the confirmed shift for that day.
    const scoped = await fetch(`${baseUrl}/api/confirmed-slots.csv`, { headers: { Authorization: 'Bearer userA' } });
    assert.equal(scoped.status, 200);
    assert.match(scoped.headers.get('content-type'), /text\/csv/);
    assert.match(scoped.headers.get('content-disposition'), /attachment; filename="deployment-sheet-/);
    const lines = (await scoped.text()).replace(/^﻿/, '').split('\r\n');
    assert.equal(lines[0], 'Name,Telegram handle,20-Jul,22-Jul');
    assert.deepEqual(lines.slice(1), ['Alice,@alice,0800-1700,1030-1830']);
    // Waiting-list and the other bot's people are excluded.
    assert.doesNotMatch(lines.join('\n'), /Bob/);
    assert.doesNotMatch(lines.join('\n'), /Carol/);

    const deploymentSheets = await fetch(`${baseUrl}/api/deployment-sheets`, {
      headers: { Authorization: 'Bearer userA' },
    });
    assert.equal(deploymentSheets.status, 200);
    assert.deepEqual(await deploymentSheets.json(), [{
      telegram_group_id: 'group-A',
      group_name: 'Alpha Group',
      start_date: '2026-07-20',
      end_date: '2026-07-26',
    }]);

    const xlsx = await fetch(`${baseUrl}/api/confirmed-slots.xlsx`, {
      headers: { Authorization: 'Bearer userA' },
    });
    assert.equal(xlsx.status, 200);
    assert.match(xlsx.headers.get('content-type'),
      /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/);
    assert.match(xlsx.headers.get('content-disposition'), /\.xlsx"/);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await xlsx.arrayBuffer()));
    const sheet = workbook.getWorksheet('Deployment');
    assert.match(String(sheet.getCell('A1').value), /Deployment Sheet/);
    assert.deepEqual(sheet.getRow(2).values.slice(1), [
      'Telegram handle', 'Name', '20-Jul', '22-Jul',
    ]);
    assert.deepEqual(sheet.getRow(3).values.slice(1), [
      '@alice', 'Alice', '0800-1700', '1030-1830',
    ]);
    assert.equal(sheet.views[0].xSplit, 2);
    assert.equal(sheet.views[0].ySplit, 2);
    assert.equal(sheet.getCell('C3').alignment.wrapText, true);
    assert.equal(sheet.getCell('C3').border.top.style, 'thin');

    const groupXlsx = await fetch(
      `${baseUrl}/api/confirmed-slots.xlsx?telegram_group_id=group-A`,
      { headers: { Authorization: 'Bearer userA' } }
    );
    assert.equal(groupXlsx.status, 200);
    const groupWorkbook = new ExcelJS.Workbook();
    await groupWorkbook.xlsx.load(Buffer.from(await groupXlsx.arrayBuffer()));
    assert.deepEqual(groupWorkbook.getWorksheet('Deployment').getRow(2).values.slice(1), [
      'Telegram handle', 'Name', '20-Jul', '22-Jul',
    ]);
    assert.equal((await fetch(
      `${baseUrl}/api/confirmed-slots.xlsx?telegram_group_id=group-B`,
      { headers: { Authorization: 'Bearer userA' } }
    )).status, 404);

    const weekXlsx = await fetch(
      `${baseUrl}/api/confirmed-slots.xlsx?telegram_group_id=group-A&start_date=2026-07-20&end_date=2026-07-26`,
      { headers: { Authorization: 'Bearer userA' } }
    );
    assert.equal(weekXlsx.status, 200);
    const weekWorkbook = new ExcelJS.Workbook();
    await weekWorkbook.xlsx.load(Buffer.from(await weekXlsx.arrayBuffer()));
    assert.deepEqual(weekWorkbook.getWorksheet('Deployment').getRow(2).values.slice(1), [
      'Telegram handle', 'Name', '20-Jul', '22-Jul',
    ]);

    // Admin can scope by bot_id; CSV quoting handles a comma in the name.
    const adminCsv = (await (await fetch(`${baseUrl}/api/confirmed-slots.csv?bot_id=bot-B`, { headers: { Authorization: 'Bearer admin' } })).text()).replace(/^﻿/, '');
    const adminLines = adminCsv.split('\r\n');
    assert.equal(adminLines[0], 'Name,Telegram handle,21-Jul');
    assert.equal(adminLines[1], '"Carol, C",@carol,0800-1700');
    assert.doesNotMatch(adminCsv, /Alice/);

    const adminSheetsForBotB = await fetch(
      `${baseUrl}/api/deployment-sheets?bot_id=bot-B`,
      { headers: { Authorization: 'Bearer admin' } }
    );
    assert.deepEqual(await adminSheetsForBotB.json(), [{
      telegram_group_id: 'group-B',
      group_name: 'Beta Group',
      start_date: '2026-07-20',
      end_date: '2026-07-26',
    }]);

    const userCannotChangeScope = await fetch(
      `${baseUrl}/api/deployment-sheets?bot_id=bot-B`,
      { headers: { Authorization: 'Bearer userA' } }
    );
    assert.deepEqual(await userCannotChangeScope.json(), [{
      telegram_group_id: 'group-A',
      group_name: 'Alpha Group',
      start_date: '2026-07-20',
      end_date: '2026-07-26',
    }]);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('deployment panel retains only the latest four fully confirmed event weeks', async () => {
  const starts = ['2026-06-29', '2026-07-06', '2026-07-13', '2026-07-20', '2026-07-27'];
  const db = {
    async listScheduledPolls() {
      return [
        ...starts.map((event_date, index) => ({
          event_id: `event-${index}`,
          telegram_group_id: 'group-A',
          bot_id: 'bot-A',
          event_date: index === 0 ? new Date(`${event_date}T00:00:00.000Z`) : event_date,
          group_name: 'Alpha Group',
          confirmation_status: index === starts.length - 1 ? 'scheduled' : 'sent',
        })),
        {
          event_id: 'event-no-confirmed-deployment',
          telegram_group_id: 'group-A',
          bot_id: 'bot-A',
          event_date: '2026-08-03',
          group_name: 'Alpha Group',
          confirmation_status: 'scheduled',
        },
      ];
    },
    async getAllocation(eventId) {
      if (eventId === 'event-no-confirmed-deployment') return [];
      return [{
        shift_id: 'shift-1',
        label: '0800-1700',
        display_order: 0,
        status: 'confirmed',
        confirmed_position: 1,
        telegram_user_id: eventId,
        telegram_username: eventId,
        display_name: eventId,
      }];
    },
  };
  const server = createServer(db, makeTelegram(), {
    enableLegacyWorkflow: false,
    requireAdminAuth: true,
    verifyUser: async (req) => {
      if (req.headers.authorization === 'Bearer enabled') return {
          id: 'user-A',
          telegram_user_id: '1',
          role: 'user',
          bot_id: 'bot-A',
          deployment_sheets_enabled: true,
        };
      if (req.headers.authorization === 'Bearer disabled') return {
            id: 'user-B',
            telegram_user_id: '2',
            role: 'user',
            bot_id: 'bot-A',
            deployment_sheets_enabled: false,
          };
      if (req.headers.authorization === 'Bearer admin') return {
        id: 'user-admin',
        telegram_user_id: '3',
        role: 'admin',
        bot_id: null,
        deployment_sheets_enabled: false,
      };
      return null;
    },
  }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${baseUrl}/api/deployment-sheets`, {
      headers: { Authorization: 'Bearer enabled' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).map((sheet) => sheet.start_date), [
      '2026-07-27', '2026-07-20', '2026-07-13', '2026-07-06',
    ]);
    assert.equal((await fetch(`${baseUrl}/api/deployment-sheets`, {
      headers: { Authorization: 'Bearer disabled' },
    })).status, 403);
    const adminResponse = await fetch(`${baseUrl}/api/deployment-sheets`, {
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(adminResponse.status, 200);
    assert.deepEqual((await adminResponse.json()).map((sheet) => sheet.start_date), [
      '2026-07-27', '2026-07-20', '2026-07-13', '2026-07-06',
    ]);

    const filteredAdminResponse = await fetch(
      `${baseUrl}/api/deployment-sheets?bot_id=bot-missing`,
      { headers: { Authorization: 'Bearer admin' } }
    );
    assert.equal(filteredAdminResponse.status, 200);
    assert.deepEqual(await filteredAdminResponse.json(), []);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

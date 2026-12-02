const test = require('node:test');
const assert = require('node:assert/strict');
const { runScheduledConfirmations } = require('../src/productionScheduler');
const { createTelegramClient } = require('../src/telegram');

function week(prefix, { start = '2026-11-30', service = 'bot-a', chatId = '-1001', messageId = null } = {}) {
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(`${start}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + index);
    return {
      id: `${prefix}-${index + 1}`,
      event_id: `${prefix}-event-${index + 1}`,
      event_date: date.toISOString().slice(0, 10),
      service,
      telegram_chat_id: chatId,
      telegram_message_id: messageId,
      header_text: 'Confirmed slots',
      footer_text: 'take note pls',
      confirmation_send_type: 'weekly_summary',
      resolved_send_at: '2026-11-27T10:00:00.000Z',
    };
  });
}

function fixture(batches, claims, { emptyEvents = [], sendError = null } = {}) {
  const byId = new Map();
  const byEvent = new Map();
  for (const batch of batches) {
    for (const row of batch) {
      byId.set(row.id, batch);
      byEvent.set(row.event_id, row);
    }
  }
  const completed = [];
  const failed = [];
  const sent = [];
  const edited = [];
  const loaded = [];
  const db = {
    async claimDueConfirmations() { return claims; },
    async getWeeklyConfirmationBatch(id) {
      loaded.push(id);
      assert.ok(byId.has(id), `unknown confirmation ${id}`);
      // Deliberately return reverse order: the message must still be Monday-Sunday.
      return [...byId.get(id)].reverse();
    },
    async getEventDate(id) { return byEvent.get(id).event_date; },
    async getAllocation(id) {
      if (emptyEvents.includes(id)) return [];
      return [{
        shift_id: `${id}-shift`, label: '0730-1230', capacity: 1,
        status: 'confirmed', telegram_user_id: id,
        telegram_username: `staff_${id.replaceAll('-', '_')}`,
      }];
    },
    async completeConfirmationSend(...args) { completed.push(args); return true; },
    async failConfirmationSend(...args) { failed.push(args); },
  };
  const telegram = {
    async sendMessage(service, chatId, html) {
      if (sendError) throw sendError;
      sent.push({ service, chatId, html });
      return { message_id: 900 + sent.length };
    },
    async editMessage(service, chatId, messageId, html) {
      if (sendError) throw sendError;
      edited.push({ service, chatId, messageId, html });
    },
  };
  return { db, telegram, completed, failed, sent, edited, loaded };
}

test('a newly due day respects the cooldown on its shared weekly message', async () => {
  const batch = week('cooldown', { messageId: 77 });
  batch[0].edit_retry_after = 39;
  const sunday = claim(batch[6]);
  const f = fixture([batch], [sunday]);
  assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram), []);
  assert.deepEqual(f.edited, []);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.failed, [[sunday.id, sunday.claim_token, 'Weekly confirmation edit is rate limited', 39]]);
});

function claim(row, extra = {}) {
  return { ...row, claim_token: `token-${row.id}`, ...extra };
}

function assertWholeWeek(html, batch) {
  let previous = -1;
  for (const row of batch) {
    const date = new Date(`${row.event_date}T00:00:00Z`);
    const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getUTCDay()];
    const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getUTCMonth()];
    const heading = `<b>${weekday} ${date.getUTCDate()} ${month}</b>`;
    const position = html.indexOf(heading);
    assert.ok(position > previous, `${heading} should appear in chronological order`);
    assert.equal(html.indexOf(heading, position + 1), -1, `${heading} should appear once`);
    previous = position;
  }
}

test('seven weekly polls produce confirmation coverage for every event date', async () => {
  const batch = week('full');
  const f = fixture([batch], batch.map((row) => claim(row)));

  assert.deepEqual(new Set(await runScheduledConfirmations(f.db, f.telegram)), new Set(batch.map((row) => row.id)));
  assert.equal(f.sent.length, 1);
  assert.equal(f.edited.length, 0);
  assertWholeWeek(f.sent[0].html, batch);
  assert.deepEqual(f.loaded, [batch[0].id], 'one context lookup should serve all seven claims');
  assert.equal(f.completed.length, 7);
  assert.equal(f.failed.length, 0);
});

test('a single Sunday refresh retains all seven dates and an empty day', async () => {
  const batch = week('refresh');
  // The claimed day has no message id; another member supplies the shared message.
  batch[0].telegram_message_id = 77;
  const sunday = claim(batch[6]);
  const f = fixture([batch], [sunday], { emptyEvents: [batch[2].event_id] });

  assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram, 1), [sunday.id]);
  assert.equal(f.sent.length, 0);
  assert.equal(f.edited.length, 1);
  assert.equal(f.edited[0].messageId, 77);
  assertWholeWeek(f.edited[0].html, batch);
  assert.match(f.edited[0].html, /<b>Wed 2 Dec<\/b>\nNo confirmed slots/);
  assert.deepEqual(f.completed.map((args) => [args[0], args[1], args[2], args[4]]), [
    [sunday.id, sunday.claim_token, 77, true],
  ]);
  assert.equal(f.failed.length, 0);
});

test('retry rows with different send times update their shared week once', async () => {
  const batch = week('retry', { messageId: 88 });
  batch[1].resolved_send_at = '2026-11-28T10:00:00.001Z';
  batch[6].resolved_send_at = '2026-11-29T10:00:00.012Z';
  const claims = [claim(batch[1]), claim(batch[6])];
  const f = fixture([batch], claims);

  assert.deepEqual(new Set(await runScheduledConfirmations(f.db, f.telegram)), new Set(claims.map((row) => row.id)));
  assert.equal(f.edited.length, 1);
  assert.equal(f.sent.length, 0);
  assertWholeWeek(f.edited[0].html, batch);
  assert.deepEqual(new Set(f.completed.map((args) => args[0])), new Set(claims.map((row) => row.id)));
  assert.equal(f.completed.length, 2);
});

test('weekly confirmation coverage stays separate across bots and event weeks', async () => {
  // Same Telegram chat and message number can belong to different bots.
  const first = week('tenant_a', { service: 'bot-a', messageId: 55 });
  const otherBot = week('tenant_b', { service: 'bot-b', messageId: 55 });
  const nextWeek = week('next_week', { service: 'bot-a', start: '2026-12-07', messageId: 66 });
  const batches = [first, otherBot, nextWeek];
  const claims = batches.map((batch) => claim(batch[6]));
  const f = fixture(batches, claims);

  assert.equal((await runScheduledConfirmations(f.db, f.telegram)).length, 3);
  assert.equal(f.edited.length, 3);
  assert.equal(f.sent.length, 0);
  for (const [index, batch] of batches.entries()) {
    const message = f.edited.find((item) => item.service === batch[0].service &&
      item.messageId === batch[0].telegram_message_id);
    assert.ok(message);
    assertWholeWeek(message.html, batch);
    for (const [otherIndex, other] of batches.entries()) {
      if (index !== otherIndex) assert.ok(!message.html.includes(`@staff_${other[0].event_id.replaceAll('-', '_')}`));
    }
  }
});

test('a failed weekly refresh only fails its claimed confirmation rows', async () => {
  const batch = week('failed', { messageId: 77 });
  const sunday = claim(batch[6]);
  const f = fixture([batch], [sunday], { sendError: new Error('Telegram unavailable') });

  assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram), []);
  assert.deepEqual(f.completed, []);
  assert.deepEqual(f.failed, [[sunday.id, sunday.claim_token, 'Telegram unavailable']]);
});

test('an unchanged weekly Telegram message completes without sending a duplicate', async () => {
  const batch = week('unchanged', { messageId: 77 });
  const sunday = claim(batch[6]);
  const f = fixture([batch], [sunday]);
  let editAttempts = 0;
  f.telegram.editMessage = async (service, chatId, messageId, html) => {
    editAttempts += 1;
    assert.equal(service, batch[0].service);
    assert.equal(chatId, batch[0].telegram_chat_id);
    assert.equal(messageId, 77);
    assertWholeWeek(html, batch);
    const error = new Error('Bad Request: message is not modified');
    error.telegramCode = 400;
    throw error;
  };

  assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram), [sunday.id]);
  assert.equal(editAttempts, 1);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.failed, []);
  assert.deepEqual(f.completed.map((args) => [args[0], args[1], args[2], args[4]]), [
    [sunday.id, sunday.claim_token, 77, true],
  ]);
});

test('unavailable weekly context never falls back to a Sunday-only confirmation', async (t) => {
  for (const mode of ['throws', 'empty']) {
    await t.test(mode, async () => {
      const batch = week(`unavailable_${mode}`, { messageId: 77 });
      const sunday = claim(batch[6]);
      const f = fixture([batch], [sunday]);
      f.db.getWeeklyConfirmationBatch = async () => {
        if (mode === 'throws') throw new Error('Batch lookup failed');
        return [];
      };

      assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram), []);
      assert.deepEqual(f.sent, []);
      assert.deepEqual(f.edited, []);
      assert.deepEqual(f.completed, []);
      assert.deepEqual(f.failed, [[
        sunday.id, sunday.claim_token,
        mode === 'throws' ? 'Batch lookup failed' : 'Weekly confirmation batch is unavailable',
      ]]);
    });
  }
});

test('per-event confirmations retain their individual date and message', async () => {
  const batch = week('individual', { service: 'WHCL', messageId: 99 });
  const monday = claim(batch[0], { confirmation_send_type: 'per_event_day' });
  const f = fixture([batch], [monday]);

  assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram), [monday.id]);
  assert.deepEqual(f.loaded, []);
  assert.equal(f.edited.length, 1);
  assert.match(f.edited[0].html, /Mon 30 Nov/);
  assert.doesNotMatch(f.edited[0].html, /Tue 1 Dec/);
  assert.equal(f.completed.length, 1);
});

test('an unchanged per-event edit completes the claim using the existing message ID', async () => {
  const batch = week('unchanged_day', { service: 'WHCL', messageId: 77 });
  const monday = claim(batch[0], { confirmation_send_type: 'per_event_day' });
  const f = fixture([batch], [monday]);
  const edits = [];
  f.telegram.editMessage = async (...args) => {
    edits.push(args);
    throw new Error('Telegram editMessageText failed: 400 Bad Request: message is not modified');
  };

  assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram), [monday.id]);
  assert.equal(edits.length, 1);
  const [service, chatId, messageId, html] = edits[0];
  assert.deepEqual([service, chatId, messageId], ['WHCL', monday.telegram_chat_id, 77]);
  assert.match(html, /Mon 30 Nov/);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.completed, [[monday.id, monday.claim_token, 77, html, true]]);
  assert.deepEqual(f.failed, []);
});

// Exercise the scheduler and the real client's retry loop with a scripted transport.
async function runEditScenario(editReplies, sendType = 'per_event_day') {
  const batch = week('edit', { service: 'WHCL', chatId: '-1001', messageId: 77 });
  const row = claim(batch[0], { confirmation_send_type: sendType });
  const { db, completed, failed } = fixture([batch], [row]);
  const edits = [];
  const sends = [];
  const editTimes = [];
  let now = 0;
  const telegram = createTelegramClient({
    tokens: { WHCL: 'fixture' },
    async sleepImpl(ms) { now += ms; },
    async fetchImpl(url, { body }) {
      const params = JSON.parse(body);
      const method = new URL(url).pathname.split('/').pop();
      if (method === 'sendMessage') {
        sends.push(params);
        return Response.json({ ok: true, result: { message_id: 88 } });
      }
      assert.equal(method, 'editMessageText');
      const reply = editReplies[edits.length];
      edits.push(params);
      editTimes.push(now);
      assert.ok(reply, 'unexpected extra edit attempt');
      if (reply instanceof Error) throw reply;
      return Response.json(reply, { status: reply.error_code || 200 });
    },
  });
  const result = await runScheduledConfirmations(db, telegram);
  assert.equal(edits[0].chat_id, '-1001');
  assert.equal(edits[0].message_id, 77);
  for (const retry of edits.slice(1)) assert.deepEqual(retry, edits[0]);
  return { row, edits, editTimes, sends, result, completed, failed };
}

test('a rate-limited edit waits the full retry_after then updates the original message', async () => {
  const f = await runEditScenario([
    { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } },
    { ok: true, result: { message_id: 77 } },
  ]);
  assert.deepEqual(f.editTimes, [0, 7000]);
  assert.deepEqual(f.result, [f.row.id]);
  assert.deepEqual(f.completed, [[f.row.id, f.row.claim_token, 77, f.edits[0].text, true]]);
  assert.deepEqual(f.sends, []);
});

test('an ambiguous weekly edit timeout can retry an already-applied edit without posting again', async () => {
  const f = await runEditScenario([
    new DOMException('The edit timed out', 'TimeoutError'),
    { ok: false, error_code: 400, description: 'Bad Request: message is not modified' },
  ], 'weekly_summary');
  assert.equal(f.edits.length, 2);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.result, [f.row.id]);
  assert.deepEqual(f.completed, [[f.row.id, f.row.claim_token, 77, f.edits[0].text, true]]);
});

test('an edit still rate-limited after its retry budget defers the claim for the final retry_after', async () => {
  // A long initial cooldown exits before sleeping. Three short cooldowns
  // exhaust the attempt budget after only the first two waits.
  for (const [cooldowns, times, sendType] of [
    [[60], [0], 'per_event_day'],
    [[2, 3, 7], [0, 2000, 5000], 'weekly_summary'],
  ]) {
    const replies = cooldowns.map((seconds) => ({
      ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: seconds },
    }));
    const f = await runEditScenario(replies, sendType);
    assert.deepEqual(f.editTimes, times);
    assert.deepEqual(f.sends, []);
    assert.deepEqual(f.completed, []);
    assert.deepEqual(f.failed, [[
      f.row.id, f.row.claim_token, 'Telegram editMessageText failed: 429 Too Many Requests', cooldowns.at(-1),
    ]]);
  }
});

test('timeouts exhaust the edit budget without replacing the original message', async () => {
  const timeout = new DOMException('The edit timed out', 'TimeoutError');
  const f = await runEditScenario([timeout, timeout, timeout]);
  assert.equal(f.edits.length, 3);
  assert.deepEqual(f.result, []);
  assert.deepEqual(f.completed, []);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.failed, [[f.row.id, f.row.claim_token, timeout.message]]);
});

test('Telegram reporting a missing original message permits exactly one replacement', async () => {
  const f = await runEditScenario([
    { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' },
  ]);
  assert.equal(f.edits.length, 1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].chat_id, f.row.telegram_chat_id);
  assert.match(f.sends[0].text, /^<b>Updated confirmation<\/b>/);
  assert.deepEqual(f.completed, [[f.row.id, f.row.claim_token, 88, f.edits[0].text, false]]);
  assert.deepEqual(f.failed, []);
});

test('an unrelated Telegram 400 error fails the claim without sending a replacement', async () => {
  const f = await runEditScenario([
    { ok: false, error_code: 400, description: "Bad Request: can't parse entities" },
  ]);
  assert.equal(f.edits.length, 1);
  assert.deepEqual(f.completed, []);
  assert.deepEqual(f.sends, []);
  assert.equal(f.failed.length, 1);
  assert.match(f.failed[0][2], /can't parse entities/);
});

test('seven per-event polls each receive their own confirmation in date order, including an empty day', async () => {
  const batch = week('daily', { service: 'WHCL' });
  const claims = [6, 0, 4, 2, 5, 1, 3].map((index) =>
    claim(batch[index], { confirmation_send_type: 'per_event_day' }));
  const f = fixture([batch], claims, { emptyEvents: [batch[2].event_id] });
  const dateLabels = ['Mon 30 Nov', 'Tue 1 Dec', 'Wed 2 Dec', 'Thu 3 Dec', 'Fri 4 Dec', 'Sat 5 Dec', 'Sun 6 Dec'];

  assert.deepEqual(await runScheduledConfirmations(f.db, f.telegram), batch.map((row) => row.id));
  assert.equal(f.sent.length, 7);
  assert.deepEqual(f.edited, []);
  assert.deepEqual(f.loaded, []);
  assert.deepEqual(f.failed, []);
  for (const [index, message] of f.sent.entries()) {
    assert.equal(message.service, 'WHCL');
    assert.equal(message.chatId, batch[index].telegram_chat_id);
    assert.ok(message.html.includes(dateLabels[index]));
    for (const [otherIndex, label] of dateLabels.entries()) {
      if (index !== otherIndex) assert.ok(!message.html.includes(label));
    }
    if (index === 2) assert.doesNotMatch(message.html, /@staff_/);
    else assert.ok(message.html.includes(`@staff_${batch[index].event_id.replaceAll('-', '_')}`));
  }
  assert.deepEqual(f.completed.map((args) => [args[0], args[1], args[2], args[4]]),
    batch.map((row, index) => [row.id, `token-${row.id}`, 901 + index, false]));
});

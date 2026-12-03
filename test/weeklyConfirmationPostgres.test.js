const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

// Opt in with a disposable local PostgreSQL container. No production URL,
// credentials, host ports, or existing databases are used by this test.
const container = process.env.WEEKLY_CONFIRMATION_TEST_CONTAINER;

test('PostgreSQL keeps seven-day confirmation batches complete', {
  skip: !container && 'Set WEEKLY_CONFIRMATION_TEST_CONTAINER to a disposable local PostgreSQL container',
}, async (t) => {
  // Keep integration-only modules out of the unit-test coverage run when this
  // suite is skipped. Real PostgreSQL verification opts in separately below.
  const { createPostgresDb } = require('../src/db/postgres');
  const { runScheduledConfirmations } = require('../src/productionScheduler');
  const database = `weekly_confirmation_${randomUUID().replaceAll('-', '')}`;
  const docker = (...args) => execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8' });
  const query = (sql) => execFileSync('docker', [
    'exec', '-i', container, 'psql', '-U', 'postgres', '-d', database,
    '--no-psqlrc', '--quiet', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1',
  ], { input: sql, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }).trim();
  const idsSql = (ids) => `array[${ids.map((id) => `'${id}'`).join(',')}]::uuid[]`;
  const rows = (sql) => JSON.parse(query(`select coalesce(json_agg(r), '[]'::json) from (${sql}) r;`));
  // Independent PostgreSQL sessions for the concurrency tests. Every session is
  // tracked so a failure cannot leave one running; dropdb --force ends the rest.
  const sessions = new Set();
  const psqlArgs = () => ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', database,
    '--no-psqlrc', '--quiet', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1'];
  const openSession = () => {
    const child = spawn('docker', psqlArgs(), { stdio: ['pipe', 'pipe', 'pipe'] });
    sessions.add(child);
    child.closed = new Promise((resolve) => child.on('close', () => { sessions.delete(child); resolve(); }));
    return child;
  };
  const queryAsync = (sql, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const child = openSession();
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`psql timed out: ${sql.slice(0, 80)}`)); }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim() || `psql exited ${code}`));
    });
    child.stdin.end(sql);
  });
  const waitForOutput = (child, marker, label) => new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), 15000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes(marker)) { clearTimeout(timer); resolve(); }
    });
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  // Barrier: the coordinator holds an exclusive advisory lock, each racing
  // session queues for the shared lock, and the coordinator releases only once
  // pg_locks shows every party queued, so the claims start together.
  let barrierKey = 7000;
  async function holdBarrier() {
    const key = (barrierKey += 1);
    const coordinator = openSession();
    const held = waitForOutput(coordinator, 'BARRIER_HELD', 'barrier lock');
    coordinator.stdin.write(`select pg_advisory_lock(${key});\n\\echo BARRIER_HELD\n`);
    await held;
    return {
      key,
      gate: `set statement_timeout = '30s';\nselect pg_advisory_lock_shared(${key});\n`,
      async releaseWhenQueued(parties) {
        const deadline = Date.now() + 30000;
        while (Number(await queryAsync(`select count(*) from pg_locks where locktype='advisory'
          and objid=${key} and objsubid=1 and not granted`)) < parties) {
          if (Date.now() > deadline) throw new Error(`fewer than ${parties} sessions reached the barrier`);
        }
        coordinator.stdin.end(`select pg_advisory_unlock(${key});\n\\q\n`);
      },
      close() { if (coordinator.exitCode === null) coordinator.kill(); },
    };
  }
  async function holdGroupLock(group) {
    const locker = openSession();
    const acquired = waitForOutput(locker, 'LOCK_ACQUIRED', 'group lock');
    locker.stdin.write(`begin; select id from telegram_groups where id='${group}' for update;\n\\echo LOCK_ACQUIRED\n`);
    await acquired;
    return async () => { locker.stdin.end('rollback;\n\\q\n'); await locker.closed; };
  }

  docker('createdb', '-U', 'postgres', database);
  try {
    query(`
      do $$ begin
        if not exists (select from pg_roles where rolname='anon') then create role anon; end if;
        if not exists (select from pg_roles where rolname='authenticated') then create role authenticated; end if;
        if not exists (select from pg_roles where rolname='service_role') then create role service_role; end if;
      end $$;
      create schema auth;
      create table auth.users(id uuid primary key);
      create function auth.uid() returns uuid language sql as $$select null::uuid$$;
    `);
    const directory = join(__dirname, '..', 'supabase', 'migrations');
    const migrations = readdirSync(directory).filter((name) => name.endsWith('.sql')).sort();
    const firstConfirmationFix = '202610020001_refresh_full_weekly_confirmation_batch.sql';
    const versionedMigration = '202612020001_version_weekly_confirmation_functions.sql';
    assert.ok(migrations.includes(firstConfirmationFix));
    assert.ok(migrations.includes(versionedMigration));
    // Build an already-sent week before either confirmation fix is installed.
    for (const file of migrations.filter((name) => name < firstConfirmationFix)) {
      query(readFileSync(join(directory, file), 'utf8'));
    }

    let nextChatId = -1001;
    function newGroup(bot = 'PSA') {
      const group = randomUUID();
      const schedule = randomUUID();
      query(`
        insert into telegram_groups(id,telegram_chat_id,group_name,service,bot_id)
          values ('${group}',${nextChatId--},'Fixture group','${bot}','${bot}');
        insert into weekly_poll_schedules(id,telegram_group_id,poll_release_day_of_week,
          poll_release_time,confirmation_day_of_week,confirmation_time)
          values ('${schedule}','${group}',3,'17:00',5,'18:00');
      `);
      return { group, schedule };
    }
    function seedBatch(owner, startDate = '2026-11-30', tags = [], custom = false) {
      const batch = [];
      const statements = [];
      for (let day = 0; day < 7; day += 1) {
        const row = { event: randomUUID(), poll: randomUUID(), confirmation: randomUUID() };
        batch.push(row);
        statements.push(`
          insert into events(id,telegram_group_id,title,event_date,operational_tags)
            values ('${row.event}','${owner.group}','Fixture event',date '${startDate}'+${day},
              array[${tags.map((tag) => `'${tag}'`).join(',')}]::text[]);
          insert into event_shifts(event_id,label,start_time,end_time,capacity,display_order)
            values ('${row.event}','0730-1230','07:30','12:30',6,0);
          insert into scheduled_polls(id,event_id,telegram_group_id,weekly_schedule_id,
            is_custom,poll_title,poll_question,poll_options,status,telegram_poll_id,resolved_release_at)
            values ('${row.poll}','${row.event}','${owner.group}','${owner.schedule}',
              ${custom},'Fixture','Fixture poll','["0730-1230","1230-1630"]','sent',
              'poll-${row.poll}',now()-interval '2 days');
          insert into confirmation_messages(id,event_id,telegram_group_id,scheduled_poll_id,
            resolved_send_at,confirmation_send_type,status)
            values ('${row.confirmation}','${row.event}','${owner.group}','${row.poll}',
              now()-interval '1 day','weekly_summary','sent');
        `);
      }
      query(statements.join('\n'));
      return batch;
    }
    const persistedWeek = seedBatch(newGroup(), '2026-12-14');
    const persistedIds = persistedWeek.map((row) => row.confirmation);
    // A vote already acknowledged by the old app must remain deduplicated
    // when Telegram resends it after the bot-scoped migration.
    assert.equal(query(`select apply_poll_response(9901,'poll-${persistedWeek[0].poll}',
      9901,'old_staff','Old',null,'Old staff',array[0],'{}','PSA')`), 't');
    query(`update confirmation_messages cm set status='sent',telegram_message_id=701,
      message_text='Old partial confirmation',
      resolved_send_at=now()-interval '1 day'
        + extract(day from e.event_date)::integer * interval '1 microsecond'
      from events e where e.id=cm.event_id and cm.id=any(${idsSql(persistedIds)});`);
    const persistedState = () => rows(`select id,status,resolved_send_at,telegram_message_id,message_text
      from confirmation_messages where id=any(${idsSql(persistedIds)}) order by id`);
    const beforeUpgrade = persistedState();
    assert.equal(new Set(beforeUpgrade.map((row) => row.resolved_send_at)).size, 7);
    for (const file of migrations.filter((name) => name >= firstConfirmationFix && name <= versionedMigration)) {
      query(readFileSync(join(directory, file), 'utf8'));
    }
    assert.deepEqual(persistedState(), beforeUpgrade,
      'applying all confirmation migrations must preserve existing sent rows');

    // Runs the real repository read path against the disposable database.
    const executingRepository = createPostgresDb({ readOnly: true, sql(parts, ...values) {
      const literal = (value) => {
        if (value == null) return 'null';
        if (Array.isArray(value)) {
          assert.ok(value.every(Number.isSafeInteger), 'fixture options must be integers');
          return `array[${value.join(',')}]::integer[]`;
        }
        const text = typeof value === 'object' && !(value instanceof Date)
          ? JSON.stringify(value) : String(value instanceof Date ? value.toISOString() : value);
        return `'${text.replaceAll("'", "''")}'`;
      };
      const text = parts.reduce((sqlText, part, index) =>
        sqlText + (index ? literal(values[index - 1]) : '') + part, '');
      if (/^\s*set\b/i.test(text)) return Promise.resolve([]);
      if (/^\s*update (?:public\.)?webhook_events\b/i.test(text)) {
        query(text);
        return Promise.resolve([]);
      }
      if (/^\s*with stopped as\b/i.test(text)) {
        return Promise.resolve([{ count: Number(query(text)) }]);
      }
      assert.match(text, /^\s*(select|with)\b/i);
      return Promise.resolve(rows(text));
    } });

    // Exercise this migration's own optional down/up at its historical schema
    // boundary. The remaining tests use the fully upgraded database.
    await t.test('populated upgrade survives old-app startup, app rollback, SQL downgrade, and re-upgrade',
      exerciseConfirmationMigration);
    const v3Signature = 'public.apply_poll_response_v3(bigint,text,bigint,text,text,text,text,integer[],jsonb,text)';
    const historicalVote = {
      updateId: 9901, pollId: `poll-${persistedWeek[0].poll}`, userId: 9901, botId: 'PSA',
      displayName: 'Old staff', optionIds: [0], rawPayload: {},
    };
    assert.equal(query(`select to_regprocedure('${v3Signature}') is null`), 't');
    assert.equal(await executingRepository.isReleaseDatabaseReady(), false,
      'an older schema must fail the staged deployment check');
    await assert.rejects(() => executingRepository.applyScheduledPollResponse(historicalVote),
      /function public\.apply_poll_response_v3\([^)]*\) does not exist/,
      'the new app must refuse the earlier database even though v2 exists');
    // Votes restored by hand from screenshots have no webhook receipt. The
    // bot-scoped migration attributes them to the poll's group bot.
    // The persisted week's group sends through its PSA bot.
    query(`insert into poll_response_events(event_id,scheduled_poll_id,telegram_poll_id,telegram_user_id,
        qualifying_response,telegram_update_id,raw_payload)
      values ('${persistedWeek[4].event}','${persistedWeek[4].poll}','poll-${persistedWeek[4].poll}',9950,true,
        -202609280000201,to_jsonb('{"source":"manual_screenshot_reconciliation","rule":"r","event_date":"2026-09-25"}'::text))`);
    for (const file of migrations.filter((name) => name > versionedMigration)) {
      query(readFileSync(join(directory, file), 'utf8'));
    }
    assert.equal(query('select bot_id from poll_response_events where telegram_update_id=-202609280000201'), 'PSA');
    assert.equal(query(`select to_regprocedure('${v3Signature}') is not null`), 't');
    assert.equal(await executingRepository.isReleaseDatabaseReady(), true,
      'the upgraded schema must pass using the app database role');
    for (const role of ['anon', 'authenticated']) {
      assert.equal(query(`select has_function_privilege('${role}','${v3Signature}','EXECUTE')`), 'f');
    }
    assert.equal(await executingRepository.applyScheduledPollResponse(historicalVote), false,
      'the upgraded repository must recognize the previously accepted vote');

    const owner = newGroup();
    const ownerChatId = query(`select telegram_chat_id from telegram_groups where id='${owner.group}'`);
    const batch = seedBatch(owner);
    seedBatch(owner, '2026-12-07');
    seedBatch(owner, '2026-11-30', ['template-testing:another-test']);
    seedBatch(owner, '2026-11-30', ['rehearsal:another-rehearsal']);
    seedBatch(newGroup());
    // A group may hold one weekly template per event category, so a second
    // template can share both the group and the event week.
    const secondTemplate = { group: owner.group, schedule: randomUUID() };
    query(`insert into weekly_poll_schedules(id,telegram_group_id,event_category,poll_release_day_of_week,
      poll_release_time,confirmation_day_of_week,confirmation_time)
      values ('${secondTemplate.schedule}','${owner.group}','second-template',3,'17:00',5,'18:00');`);
    const otherTemplate = seedBatch(secondTemplate);
    const custom = seedBatch(owner, '2026-11-30', [], true);
    const confirmationIds = batch.map((row) => row.confirmation);
    const expectedIds = [...confirmationIds].sort();
    const batchIds = () => rows(`select id from weekly_confirmation_batch_v2('${batch[0].confirmation}')`)
      .map((row) => row.id).sort();
    let repositorySql;
    const repository = createPostgresDb({ readOnly: true, sql(parts, ...values) {
      repositorySql = parts.reduce((text, part, index) => text + (index ?
        `'${String(values[index - 1]).replaceAll("'", "''")}'` : '') + part, '');
      return Promise.resolve([]);
    } });

    await t.test('batch context excludes other tenants, weeks, tests, and custom polls', () => {
      assert.deepEqual(batchIds(), expectedIds);
      assert.deepEqual(rows(`select id from weekly_confirmation_batch_v2('${custom[0].confirmation}')`)
        .map((row) => row.id), [custom[0].confirmation]);
    });

    await t.test('batch context excludes another weekly template in the same group and week', () => {
      assert.deepEqual(batchIds(), expectedIds);
      assert.deepEqual(rows(`select id from weekly_confirmation_batch_v2('${otherTemplate[0].confirmation}')`)
        .map((row) => row.id).sort(), otherTemplate.map((row) => row.confirmation).sort());
    });

    await t.test('limit of one seed still claims all seven due days', () => {
      query(`update confirmation_messages set status='scheduled' where id=any(${idsSql(confirmationIds)});`);
      const claimed = rows('select id from claim_due_confirmations_v2(1)');
      assert.deepEqual(claimed.map((row) => row.id).sort(), expectedIds);
      assert.equal(query('select count(*) from claim_due_confirmations_v2(1)'), '0');
    });

    await t.test('a concurrent worker skips a locked group instead of claiming separate days', async () => {
      query(`update confirmation_messages set status='scheduled',claimed_at=null,claim_token=null
        where id=any(${idsSql(confirmationIds)});`);
      const locker = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres',
        '-d', database, '--no-psqlrc', '--quiet', '--tuples-only', '--no-align',
        '--set', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'pipe', 'pipe'] });
      const closed = new Promise((resolve, reject) => {
        locker.once('error', reject);
        locker.once('close', (code) => code === 0 ? resolve() : reject(new Error(`Lock session exited ${code}`)));
      });
      const locked = new Promise((resolve, reject) => {
        let output = '';
        locker.once('error', reject);
        locker.stdout.on('data', (chunk) => {
          output += chunk;
          if (output.includes('LOCK_ACQUIRED')) resolve();
        });
        locker.stderr.on('data', (chunk) => reject(new Error(String(chunk))));
      });
      locker.stdin.write(`begin; select id from telegram_groups where id='${owner.group}' for update;\n\\echo LOCK_ACQUIRED\n`);
      try {
        await locked;
        assert.equal(query("set statement_timeout='2s'; select count(*) from claim_due_confirmations_v2(1)"), '0');
      } finally {
        locker.stdin.end('rollback;\n\\q\n');
        await closed;
      }
      assert.deepEqual(rows('select id from claim_due_confirmations_v2(1)').map((row) => row.id).sort(), expectedIds);
    });

    await t.test('manual repository claims and reads the entire week, with no single-row fallback', async () => {
      query(`update confirmation_messages set status='scheduled',claimed_at=null,claim_token=null
        where id=any(${idsSql(confirmationIds)});`);
      await repository.claimSpecificConfirmation(batch[0].poll);
      assert.equal(query(repositorySql), '');
      await repository.claimSpecificConfirmationBatch(batch[0].poll);
      const claimedIds = query(repositorySql).split('\n').filter(Boolean).map((line) => line.split('|')[0]);
      assert.deepEqual(claimedIds.sort(), expectedIds);
      await repository.getWeeklyConfirmationBatch(batch[0].confirmation);
      const context = rows(repositorySql);
      assert.deepEqual(context.map((row) => row.id).sort(), expectedIds);
      assert.ok(context.every((row) => row.service === 'PSA'
        && String(row.telegram_chat_id) === ownerChatId));
    });

    await t.test('late votes on different days rearm every date without changing original times', () => {
      query(`update confirmation_messages set status='sent',telegram_message_id=99,
        claimed_at=null,claim_token=null where id=any(${idsSql(confirmationIds)});`);
      const before = rows(`select id,resolved_send_at from confirmation_messages
        where id=any(${idsSql(confirmationIds)}) order by id`);
      for (let day = 0; day < 2; day += 1) {
        assert.equal(query(`select apply_poll_response_v2(${day + 1},'poll-${batch[day].poll}',
          42,'fixture_user','Fixture',null,'Fixture',array[0],'{}','PSA')`), 't');
        assert.equal(query(`select count(*) from confirmation_messages
          where id=any(${idsSql(confirmationIds)}) and status='scheduled'`), '7');
        assert.deepEqual(rows(`select id,resolved_send_at from confirmation_messages
          where id=any(${idsSql(confirmationIds)}) order by id`), before);
        query(`update confirmation_messages set status='updated' where id=any(${idsSql(confirmationIds)});`);
      }
    });

    await t.test('a late vote never rearms other weeks, tenants, templates, tests, or custom polls', () => {
      const others = () => rows(`select id,status,resolved_send_at from confirmation_messages
        where not (id=any(${idsSql(confirmationIds)})) order by id`);
      const before = others();
      assert.equal(before.length, 49, 'fixture should hold seven non-target weekly batches');
      // The pre-migration week was already edited during the rollback rehearsal.
      const previouslyEdited = new Set(persistedIds);
      assert.ok(before.every((row) => row.status === (previouslyEdited.has(row.id) ? 'updated' : 'sent')));
      assert.equal(query(`select apply_poll_response_v2(3,'poll-${batch[3].poll}',
        43,'other_user','Other',null,'Other',array[0],'{}','PSA')`), 't');
      assert.equal(query(`select count(*) from confirmation_messages
        where id=any(${idsSql(confirmationIds)}) and status='scheduled'`), '7');
      assert.deepEqual(others(), before);
      // Restore the state the following retry scenario expects.
      query(`update confirmation_messages set status='updated' where id=any(${idsSql(confirmationIds)});`);
    });

    await t.test('historically split timestamps and a single failed retry retain full context', () => {
      query(`update confirmation_messages set resolved_send_at=resolved_send_at+
        (extract(day from e.event_date)::integer * interval '1 microsecond')
        from events e where e.id=confirmation_messages.event_id
          and confirmation_messages.id=any(${idsSql(confirmationIds)});
        update confirmation_messages set status='failed' where id='${batch[6].confirmation}';`);
      assert.deepEqual(batchIds(), expectedIds);
      assert.deepEqual(rows('select id from claim_due_confirmations_v2(1)').map((row) => row.id),
        [batch[6].confirmation]);
      assert.deepEqual(batchIds(), expectedIds);
    });

    await t.test('unsent or cancelled polls never become confirmation context', () => {
      query(`update scheduled_polls set status='failed',telegram_poll_id=null
        where id='${batch[0].poll}';
        update scheduled_polls set status='cancelled' where id='${batch[1].poll}';`);
      assert.deepEqual(batchIds(), batch.slice(2).map((row) => row.confirmation).sort());
    });

    await t.test('poll-user upserts retain last-known handles and names omitted by later updates', () => {
      const user = () => rows(`select telegram_username,first_name,last_name,display_name
        from telegram_users where telegram_user_id=777`)[0];
      const quoted = (value) => (value === null ? 'null' : `'${value}'`);
      const vote = (updateId, username, lastName, displayName) => assert.equal(query(
        `select apply_poll_response_v2(${updateId},'poll-${batch[4].poll}',777,${quoted(username)},
          'Keep',${quoted(lastName)},'${displayName}',array[0],'{}','PSA')`), 't');
      vote(2001, 'keep_me', 'Member', 'Keep Member');
      // Telegram omits username and last_name when a user has none set.
      vote(2002, null, null, 'Keep');
      assert.deepEqual(user(), {
        telegram_username: 'keep_me', first_name: 'Keep', last_name: 'Member', display_name: 'Keep',
      });
      // Retention must not freeze a handle the user later changes.
      vote(2003, 'renamed_member', null, 'Keep');
      assert.equal(user().telegram_username, 'renamed_member');
      assert.equal(user().last_name, 'Member');
    });

    await t.test('poll details list current selections while response history keeps withdrawals', async () => {
      for (const [updateId, userId, options] of [
        [3001, 501, 'array[0]'], [3002, 501, `'{}'::integer[]`], [3003, 502, 'array[0]'],
      ]) {
        assert.equal(query(`select apply_poll_response_v2(${updateId},'poll-${batch[5].poll}',${userId},
          'member_${userId}','Member',null,'Member ${userId}',${options},'{}','PSA')`), 't');
      }
      const details = await executingRepository.getScheduledPollDetails(batch[5].poll);
      assert.deepEqual(details.participants.map((row) => row.telegram_user_id), ['502']);
      assert.deepEqual(details.responses.map((row) => row.telegram_user_id), ['501', '501', '502']);
    });

    // ---- Genuinely concurrent workers ---------------------------------------
    // These race independent sessions and prove claim ownership. They do not
    // prove exactly-once delivery across a crash after Telegram accepts a
    // message but before complete_confirmation_send commits: once the claim
    // expires, that week can be sent again.
    const raceA = newGroup();
    const raceA2 = { group: raceA.group, schedule: randomUUID() };
    query(`insert into weekly_poll_schedules(id,telegram_group_id,event_category,poll_release_day_of_week,
      poll_release_time,confirmation_day_of_week,confirmation_time)
      values ('${raceA2.schedule}','${raceA.group}','race-second',3,'17:00',5,'18:00');`);
    const raceBatches = {
      a_week1: seedBatch(raceA, '2026-11-30'),
      a_week2: seedBatch(raceA, '2026-12-07'),
      a_testing: seedBatch(raceA, '2026-11-30', ['template-testing:race']),
      a_rehearsal: seedBatch(raceA, '2026-11-30', ['rehearsal:race']),
      a_template2: seedBatch(raceA2, '2026-11-30'),
      b_week1: seedBatch(newGroup(), '2026-11-30'),
      c_week1: seedBatch(newGroup(), '2026-11-30'),
    };
    const batchOf = new Map();
    for (const [name, members] of Object.entries(raceBatches)) {
      for (const row of members) batchOf.set(row.confirmation, name);
    }
    const raceIds = [...batchOf.keys()];
    // Make exactly `ids` due: differing per-day and per-round retry times, and
    // each Sunday a failed retry with a later due time. Everything else is idle.
    function armDue(ids, seed) {
      query(`update confirmation_messages set status='sent',claim_token=null,claimed_at=null
          where not (id=any(${idsSql(ids)}));
        update confirmation_messages cm set
          status=case when extract(isodow from e.event_date)=7 then 'failed' else 'scheduled' end,
          claim_token=null, claimed_at=null, telegram_message_id=null,
          resolved_send_at=now()-interval '1 day'
            + extract(day from e.event_date)::integer * interval '1 microsecond'
            + ((${seed} * 7919 + abs(hashtext(cm.id::text)) % 1000) * interval '1 millisecond')
            + case when extract(isodow from e.event_date)=7 then interval '2 hours' else interval '0' end
        from events e where e.id=cm.event_id and cm.id=any(${idsSql(ids)});`);
    }
    async function raceClaims(workers, attempts) {
      const barrier = await holdBarrier();
      try {
        const results = Array.from({ length: workers }, (_, worker) => queryAsync(barrier.gate +
          Array.from({ length: attempts }, (__, call) =>
            `select '${call + 1}|' || id from claim_due_confirmations_v2(1);`).join('\n'), 60000)
          .then((output) => output.split('\n').filter((line) => /^\d+\|/.test(line)).map((line) => {
            const [call, id] = line.split('|');
            return { worker, call: Number(call), id };
          })));
        for (const result of results) result.catch(() => {});
        await barrier.releaseWhenQueued(workers);
        return (await Promise.all(results)).flat();
      } finally {
        barrier.close();
      }
    }
    function drain() {
      const drained = [];
      for (let call = 1; call <= 20; call += 1) {
        const ids = rows('select id from claim_due_confirmations_v2(1)').map((row) => row.id);
        if (!ids.length) break;
        drained.push(...ids.map((id) => ({ worker: 'drain', call, id })));
      }
      return drained;
    }
    // Each claim statement must own exactly one whole batch, and each batch
    // exactly one statement: no sharing, no subsets, no mixed contexts.
    function batchOwners(claims, label) {
      const ids = claims.map((claim) => claim.id);
      assert.equal(new Set(ids).size, ids.length, `${label}: a confirmation was claimed twice`);
      const statements = new Map();
      for (const claim of claims) {
        const key = `${claim.worker}#${claim.call}`;
        if (!statements.has(key)) statements.set(key, []);
        statements.get(key).push(claim.id);
      }
      const owners = new Map();
      for (const [key, claimed] of statements) {
        const names = new Set(claimed.map((id) => batchOf.get(id)));
        assert.equal(names.size, 1, `${label}: ${key} mixed contexts ${[...names]}`);
        const [name] = names;
        assert.deepEqual([...claimed].sort(), raceBatches[name].map((row) => row.confirmation).sort(),
          `${label}: ${key} claimed only part of ${name}`);
        assert.ok(!owners.has(name), `${label}: ${name} owned by ${owners.get(name)} and ${key}`);
        owners.set(name, key);
      }
      return owners;
    }

    await t.test('simultaneous workers never split, share, or duplicate a seven-day batch', { timeout: 600000 }, async (st) => {
      const ROUNDS = 15;
      const WORKERS = 6;
      let contendedFirstCalls = 0;
      let multiGroupFirstCalls = 0;
      let concurrentClaims = 0;
      for (let round = 1; round <= ROUNDS; round += 1) {
        armDue(raceIds, round);
        const raced = await raceClaims(WORKERS, 6);
        concurrentClaims += raced.length;
        const first = raced.filter((claim) => claim.call === 1);
        contendedFirstCalls += WORKERS - new Set(first.map((claim) => claim.worker)).size;
        if (new Set(first.map((claim) => batchOf.get(claim.id)[0])).size >= 2) multiGroupFirstCalls += 1;
        const all = [...raced, ...drain()];
        const owners = batchOwners(all, `round ${round}`);
        assert.equal(owners.size, Object.keys(raceBatches).length, `round ${round}: every batch claimed once`);
        assert.equal(all.length, raceIds.length);
        // Independent of worker output: each batch carries one claim timestamp.
        const state = rows(`select id,status,claimed_at from confirmation_messages where id=any(${idsSql(raceIds)})`);
        assert.ok(state.every((row) => row.status === 'sending'), `round ${round}: unclaimed rows remain`);
        for (const name of Object.keys(raceBatches)) {
          const stamps = new Set(state.filter((row) => batchOf.get(row.id) === name).map((row) => row.claimed_at));
          assert.equal(stamps.size, 1, `round ${round}: ${name} was claimed by more than one statement`);
        }
      }
      // A serialised run would let every worker's first call claim a batch.
      assert.ok(contendedFirstCalls > 0, 'workers never overlapped; the race was not exercised');
      st.diagnostic(`rounds=${ROUNDS} workers=${WORKERS} concurrentClaims=${concurrentClaims}/${ROUNDS * raceIds.length} ` +
        `contendedFirstCalls=${contendedFirstCalls} roundsWithMultiGroupFirstCalls=${multiGroupFirstCalls}`);
    });

    await t.test('other groups progress while one group is locked by another worker', { timeout: 120000 }, async () => {
      armDue(raceIds, 99);
      const release = await holdGroupLock(raceA.group);
      let owners;
      try {
        owners = batchOwners(await raceClaims(4, 4), 'group A held');
      } finally {
        await release();
      }
      assert.deepEqual([...owners.keys()].sort(), ['b_week1', 'c_week1']);
      const after = batchOwners(drain(), 'after release');
      assert.deepEqual([...after.keys()].sort(),
        ['a_rehearsal', 'a_template2', 'a_testing', 'a_week1', 'a_week2']);
    });

    await t.test('concurrent scheduler runs deliver one complete week exactly once', { timeout: 300000 }, async () => {
      const week = seedBatch(newGroup(), '2026-11-30');
      const weekIds = week.map((row) => row.confirmation);
      const literal = (value) => (value === null || value === undefined ? 'null'
        : ['number', 'bigint', 'boolean'].includes(typeof value) ? String(value)
          : `'${String(value instanceof Date ? value.toISOString() : value).replaceAll("'", "''")}'`);
      let gate = '';
      // The real repository SQL, executed through independent psql sessions.
      // Claim statements wait at the database barrier so both runs collide.
      const repository = createPostgresDb({ readOnly: true, sql(parts, ...values) {
        const text = parts.reduce((sqlText, part, index) => sqlText + (index ? literal(values[index - 1]) : '') + part, '');
        if (/^\s*set\b/i.test(text)) return Promise.resolve([]);
        const prefix = /claim_due_confirmations_v2/.test(text) ? gate : '';
        // json_agg separates elements with newlines; the gate only adds blank
        // lines, which queryAsync trims, so parse the whole output.
        return queryAsync(`${prefix}select coalesce(json_agg(r), '[]'::json) from (${text}) r;`, 60000)
          .then((output) => JSON.parse(output));
      } });
      const db = {
        claimDueConfirmations: repository.claimDueConfirmations,
        getWeeklyConfirmationBatch: repository.getWeeklyConfirmationBatch,
        getAllocation: repository.getAllocation,
        completeConfirmationSend: repository.completeConfirmationSend,
        failConfirmationSend: repository.failConfirmationSend,
      };
      const headings = ['Mon 30 Nov', 'Tue 1 Dec', 'Wed 2 Dec', 'Thu 3 Dec', 'Fri 4 Dec', 'Sat 5 Dec', 'Sun 6 Dec'];
      for (let round = 1; round <= 6; round += 1) {
        armDue(weekIds, round);
        const sent = [];
        const edited = [];
        const failed = [];
        const telegram = {
          async sendMessage(service, chatId, html) { sent.push(html); return { message_id: 8000 + round }; },
          async editMessage(...args) { edited.push(args); },
        };
        const barrier = await holdBarrier();
        gate = barrier.gate;
        let results;
        try {
          const runs = Promise.all([1, 2].map(() => runScheduledConfirmations({
            ...db,
            async failConfirmationSend(...args) { failed.push(args); return db.failConfirmationSend(...args); },
          }, telegram, 1)));
          runs.catch(() => {});
          await barrier.releaseWhenQueued(2);
          results = await runs;
        } finally {
          gate = '';
          barrier.close();
        }
        assert.deepEqual(failed, [], `round ${round}: no confirmation failed`);
        assert.equal(sent.length, 1, `round ${round}: exactly one Telegram delivery`);
        assert.equal(edited.length, 0);
        assert.ok(results.some((completed) => completed.length === 0), `round ${round}: one run owned the week`);
        assert.deepEqual(results.flat().sort(), [...weekIds].sort());
        let previous = -1;
        for (const heading of headings) {
          const position = sent[0].indexOf(`<b>${heading}</b>`);
          assert.ok(position > previous, `round ${round}: ${heading} missing or out of order`);
          assert.equal(sent[0].indexOf(`<b>${heading}</b>`, position + 1), -1);
          previous = position;
        }
        assert.equal(sent[0].match(/No confirmed slots/g).length, 7);
        const state = rows(`select status,telegram_message_id from confirmation_messages where id=any(${idsSql(weekIds)})`);
        assert.ok(state.every((row) => row.status === 'sent' && Number(row.telegram_message_id) === 8000 + round),
          `round ${round}: every day completed against the single delivered message`);
      }
    });

    const whcl = seedBatch(newGroup('WHCL'))[0];
    const psa = persistedWeek[0];
    const vote = (id, bot, poll, voter, fn = 'apply_poll_response_v3') => `select public.${fn}(
      ${id},'poll-${poll.poll}',${voter},null,'Fixture',null,'Fixture',array[0],'{}','${bot}')`;
    const voteBots = (id) => rows(`select bot_id from poll_response_events
      where telegram_update_id=${id} order by bot_id`).map((r) => r.bot_id);
    const receipts = (id) => rows(`select bot_id,processing_status,error from webhook_events
      where bot_update_id=${id} order by bot_id`);

    await t.test('a historical vote retains its bot and idempotency through upgrade and app rollback', () => {
      assert.deepEqual(voteBots(9901), ['PSA']);
      assert.equal(query(vote(9901, 'PSA', psa, 9901, 'apply_poll_response_v2')), 'f');
      assert.equal(query(vote(9901, 'WHCL', whcl, 9901)), 't');
      assert.deepEqual(voteBots(9901), ['PSA', 'WHCL']);
      // An archived app still writes both legacy tables without the new columns.
      assert.equal(query(`select apply_poll_response(9902,'poll-${psa.poll}',9902,
        null,'Old',null,'Old',array[0],'{}','PSA')`), 't');
      assert.equal(query(vote(9902, 'PSA', psa, 9902)), 'f');
      assert.deepEqual(voteBots(9902), ['PSA']);
    });

    await t.test('simultaneous deliveries with the same update number record one vote per bot', async () => {
      const barrier = await holdBarrier();
      try {
        const deliveries = [vote(9903, 'PSA', psa, 9903), vote(9903, 'WHCL', whcl, 9903),
          vote(9903, 'PSA', psa, 9903)];
        const runs = Promise.all(deliveries.map((stmt) => queryAsync(barrier.gate + stmt)));
        runs.catch(() => {});
        await barrier.releaseWhenQueued(deliveries.length);
        const [first, otherBot, replay] = await runs;
        assert.deepEqual([first, replay].sort(), ['f', 't']);
        assert.equal(otherBot, 't');
      } finally {
        barrier.close();
      }
      assert.equal(query(vote(9903, 'WHCL', whcl, 9903)), 'f');
      assert.deepEqual(voteBots(9903), ['PSA', 'WHCL']);
      assert.deepEqual(receipts(9903), [
        { bot_id: 'PSA', processing_status: 'processed', error: null },
        { bot_id: 'WHCL', processing_status: 'processed', error: null },
      ]);
    });

    await t.test('a database error rolls back the vote and receipt; retry applies exactly once', async () => {
      // Fail after the function has inserted the receipt, user and response.
      query(`create function fixture_interrupt_vote() returns trigger language plpgsql as $$
        begin raise exception 'temporary fixture vote failure'; end $$;
        create trigger fixture_interrupt_vote before insert on poll_participants
        for each row when (new.telegram_user_id=9904) execute function fixture_interrupt_vote();`);
      const retry = vote(9904, 'PSA', psa, 9904);
      try {
        await assert.rejects(queryAsync(retry), /temporary fixture vote failure/);
        assert.deepEqual(receipts(9904), []);
        assert.deepEqual(voteBots(9904), []);
        assert.equal(query('select count(*) from telegram_users where telegram_user_id=9904'), '0');
      } finally {
        query('drop trigger fixture_interrupt_vote on poll_participants; drop function fixture_interrupt_vote();');
      }
      assert.equal(query(retry), 't');
      assert.equal(query(retry), 'f');
      assert.deepEqual(voteBots(9904), ['PSA']);
      assert.deepEqual(receipts(9904), [{ bot_id: 'PSA', processing_status: 'processed', error: null }]);
      assert.equal(query(`select count(*) from poll_participants where event_id='${psa.event}'
        and telegram_user_id=9904 and status='confirmed'`), '1');
    });

    await t.test('generic begin and finish isolate bot statuses even beside a legacy worker', async () => {
      // This is the old worker's real conflict target and unscoped finish predicate.
      const legacyBegin = `insert into webhook_events (telegram_update_id, bot_id, update_type)
        values (9905,'PSA','group_seen') on conflict (telegram_update_id) do nothing returning id`;
      assert.ok(query(legacyBegin));
      assert.equal(await executingRepository.beginWebhookEvent(9905, 'WHCL', 'group_seen'), true);
      assert.equal(await executingRepository.beginWebhookEvent(9905, 'WHCL', 'group_seen'), false);
      await executingRepository.finishWebhookEvent(9905, 'WHCL', 'failed', 'temporary fixture error');
      assert.deepEqual(receipts(9905), [
        { bot_id: 'PSA', processing_status: 'processing', error: null },
        { bot_id: 'WHCL', processing_status: 'failed', error: 'temporary fixture error' },
      ]);
      query("update webhook_events set processing_status='processed',processed_at=now() where telegram_update_id=9905");
      assert.equal(await executingRepository.beginWebhookEvent(9905, 'WHCL', 'group_seen'), true);
      await executingRepository.finishWebhookEvent(9905, 'WHCL', 'ignored');
      assert.equal(query(legacyBegin), '');
      assert.equal(await executingRepository.beginWebhookEvent(9905, 'PSA', 'group_seen'), false);
      assert.equal(await executingRepository.beginWebhookEvent(9905, 'WHCL', 'group_seen'), false);
      assert.deepEqual(receipts(9905), [
        { bot_id: 'PSA', processing_status: 'processed', error: null },
        { bot_id: 'WHCL', processing_status: 'ignored', error: null },
      ]);
    });

    await t.test('rate-limited edits retain their message and due time across workers and manual retries', async () => {
      const rehearsal = randomUUID();
      const [target] = seedBatch(newGroup(), '2026-12-28', [`rehearsal:${rehearsal}`, 'rehearsal-clear:0']);
      const token = randomUUID();
      const targetRow = `from confirmation_messages where id='${target.confirmation}'`;
      const originalDue = query(`select resolved_send_at ${targetRow}`);
      query(`update confirmation_messages set status='sending', claimed_at=now(), claim_token='${token}',
        telegram_message_id=77 where id='${target.confirmation}'`);
      await repository.failConfirmationSend(target.confirmation, randomUUID(), 'stale worker', 3600);
      query(repositorySql);
      assert.equal(query(`select status ${targetRow}`), 'sending');
      await repository.failConfirmationSend(target.confirmation, token, 'rate limited', 3600);
      query(repositorySql);
      assert.equal(query(`select status || '|' || retry_count || '|' || telegram_message_id ${targetRow}`), 'failed|1|77');
      assert.equal(query(`select resolved_send_at ${targetRow}`), originalDue);
      assert.equal(query(`select count(*) from claim_due_confirmations_v2(50) where id='${target.confirmation}'`), '0');
      await repository.getWeeklyConfirmationBatch(target.confirmation);
      const cooling = rows(repositorySql).find(row => row.id === target.confirmation);
      assert.ok(cooling.edit_retry_after > 3500 && cooling.edit_retry_after <= 3600);
      await repository.claimSpecificConfirmationBatch(target.poll);
      assert.equal(query(repositorySql), '');
      await repository.claimTemplateRehearsalConfirmations(rehearsal);
      assert.equal(query(repositorySql), '');
      query(`update confirmation_messages set confirmation_send_type='per_event_day' where id='${target.confirmation}'`);
      await repository.claimSpecificConfirmation(target.poll);
      assert.equal(query(repositorySql), '');
      // Advance this row's eligibility without making the test sleep for an hour.
      query(`update confirmation_messages set claimed_at=claimed_at-interval '61 minutes'
        where id='${target.confirmation}'`);
      assert.equal(query(`select telegram_message_id from claim_due_confirmations_v2(50)
        where id='${target.confirmation}'`), '77');
    });

    await t.test('disabled groups cannot claim polls and stale unsent claims retire automatically', async () => {
      const owner = newGroup();
      const pollIds = [randomUUID(), randomUUID(), randomUUID()];
      const eventIds = pollIds.map(() => randomUUID());
      const confirmationIds = pollIds.map(() => randomUUID());
      const statuses = ['scheduled', 'sending', 'sending'];
      for (let i = 0; i < pollIds.length; i += 1) {
        query(`
          insert into events(id,telegram_group_id,title,event_date)
            values ('${eventIds[i]}','${owner.group}','Disabled group event','2026-12-20');
          insert into scheduled_polls(id,event_id,telegram_group_id,weekly_schedule_id,
            poll_title,poll_question,poll_options,status,resolved_release_at,claimed_at)
            values ('${pollIds[i]}','${eventIds[i]}','${owner.group}','${owner.schedule}',
              'Fixture','Fixture poll','["A","B"]','${statuses[i]}',now()-interval '1 hour',
              ${i === 1 ? "now()-interval '11 minutes'" : i === 2 ? 'now()' : 'null'});
          insert into confirmation_messages(id,event_id,telegram_group_id,scheduled_poll_id,
            resolved_send_at,status)
            values ('${confirmationIds[i]}','${eventIds[i]}','${owner.group}',
              '${pollIds[i]}',now()+interval '1 day','scheduled');
        `);
      }
      query(`update telegram_groups set enabled=false where id='${owner.group}'`);
      assert.ok(!(await executingRepository.listManagedWeeklySchedules())
        .some((schedule) => schedule.id === owner.schedule),
      'the scheduler must not generate replacement polls for a disabled group');
      assert.equal(query(`select count(*) from claim_due_polls(10)
        where id=any(${idsSql(pollIds)})`), '0');
      assert.equal(query(`select status from scheduled_polls where id='${pollIds[0]}'`), 'scheduled',
        'a disabled group must not be marked sending by the claim function');
      assert.equal(await executingRepository.cancelUnsentPollsForDisabledGroups(), 2);
      assert.deepEqual(rows(`select status from scheduled_polls where id=any(${idsSql(pollIds)})
        order by id`).map((row) => row.status).sort(), ['cancelled', 'cancelled', 'sending']);
      assert.equal(query(`select status from scheduled_polls where id='${pollIds[2]}'`), 'sending',
        'an in-flight send must not be cancelled');
      query(`update scheduled_polls set claimed_at=now()-interval '11 minutes'
        where id='${pollIds[2]}'`);
      assert.equal(await executingRepository.cancelUnsentPollsForDisabledGroups(), 1);
      assert.equal(query(`select count(*) from confirmation_messages
        where id=any(${idsSql(confirmationIds)}) and status='cancelled'`), '3');
    });

    async function exerciseConfirmationMigration() {
      const signatures = [
        'public.weekly_confirmation_batch_v2(uuid)',
        'public.apply_poll_response_v2(bigint,text,bigint,text,text,text,text,integer[],jsonb,text)',
        'public.claim_due_confirmations_v2(integer)',
      ];
      const legacySignatures = signatures.map((signature) => signature.replace('_v2(', '('));
      const exists = (signature) => query(`select to_regprocedure('${signature}') is not null`) === 't';
      const definitions = () => signatures.map((signature) =>
        query(`select md5(pg_get_functiondef('${signature}'::regprocedure))`));
      const persistedBatchIds = () => rows(`select id from weekly_confirmation_batch_v2(
        '${persistedWeek[6].confirmation}')`).map((row) => row.id).sort();
      const expected = [...persistedIds].sort();
      assert.deepEqual(persistedBatchIds(), expected);
      assert.ok([...signatures, ...legacySignatures].every(exists),
        'new and old SQL entry points must coexist after the additive migration');
      for (const signature of signatures) {
        for (const role of ['anon', 'authenticated']) {
          assert.equal(query(`select has_function_privilege('${role}','${signature}','EXECUTE')`), 'f',
            `${role} must not execute ${signature}`);
        }
      }
      const versionedDefinitions = definitions();

      // These historical declarations match the two function bodies that live
      // main (ec8c835) installed at every cold start, apart from formatting.
      // Reapply only the functions: replaying whole migrations would alter
      // unrelated schema and would not model the old app's startup behavior.
      function historicalDeclaration(file, name) {
        const source = readFileSync(join(directory, file), 'utf8');
        const start = source.indexOf(`create or replace function public.${name}(`);
        const end = source.indexOf('end $$;', start);
        assert.ok(start >= 0 && end > start, `${file} must retain ${name}`);
        return source.slice(start, end + 'end $$;'.length);
      }
      const oldApply = historicalDeclaration('202607240001_multi_tenant.sql', 'apply_poll_response');
      const oldClaimSql = historicalDeclaration('20260928124500_prioritize_scheduled_poll_claims.sql',
        'claim_due_confirmations');
      assert.match(oldApply, /where scheduled_poll_id=v_poll\.id and status in \('sent','updated'\)/);
      assert.match(oldClaimSql, /for update of cm skip locked/);
      query(oldApply);
      query(oldClaimSql);
      assert.deepEqual(definitions(), versionedDefinitions,
        'a cold start of the old app must not overwrite any v2 function');
      assert.deepEqual(persistedState(), beforeUpgrade,
        'old-app startup must not rewrite an existing sent confirmation');
      assert.deepEqual(rows(`select id from weekly_confirmation_batch(
        '${persistedWeek[6].confirmation}')`).map((row) => row.id).sort(), expected);

      // An old worker can still use its original RPCs. Its Sunday-only vote
      // refresh leaves a real, partially updated week for the next release.
      query(`update confirmation_messages set status='sent',claim_token=null,claimed_at=null
        where not (id=any(${idsSql(persistedIds)}));`);
      const sunday = persistedWeek[6];
      assert.equal(query(`select apply_poll_response(9101,'poll-${sunday.poll}',
        9101,'legacy_staff','Legacy',null,'Legacy staff',array[0],'{}','PSA')`), 't');
      let state = persistedState();
      assert.deepEqual(state.filter((row) => row.status === 'scheduled').map((row) => row.id),
        [sunday.confirmation]);
      assert.notEqual(state.find((row) => row.id === sunday.confirmation).resolved_send_at,
        beforeUpgrade.find((row) => row.id === sunday.confirmation).resolved_send_at);
      const oldClaim = rows('select id,claim_token from claim_due_confirmations(1)');
      assert.deepEqual(oldClaim.map((row) => row.id), [sunday.confirmation]);
      assert.equal(query(`select complete_confirmation_send('${sunday.confirmation}',
        '${oldClaim[0].claim_token}',701,'Old Sunday-only edit',true)`), 't');
      state = persistedState();
      assert.equal(state.find((row) => row.id === sunday.confirmation).status, 'updated');
      assert.ok(state.filter((row) => row.status === 'sent').length === 6);

      // Re-upgrade the application: its v2 vote must rearm all seven persisted
      // days without changing either the old due times or the shared message.
      const beforeNewVote = persistedState();
      assert.equal(query(`select apply_poll_response_v2(9102,'poll-${persistedWeek[0].poll}',
        9102,'new_staff','New',null,'New staff',array[0],'{}','PSA')`), 't');
      state = persistedState();
      assert.ok(state.every((row) => row.status === 'scheduled'));
      assert.deepEqual(state.map((row) => row.resolved_send_at),
        beforeNewVote.map((row) => row.resolved_send_at));
      assert.ok(state.every((row) => Number(row.telegram_message_id) === 701));

      // Exercise the same repository adapter used by the other SQL read-path
      // checks, against the persisted rows from before the migration.
      const repository = executingRepository;
      const workerDb = {
        claimDueConfirmations: repository.claimDueConfirmations,
        getWeeklyConfirmationBatch: repository.getWeeklyConfirmationBatch,
        getAllocation: repository.getAllocation,
        completeConfirmationSend: repository.completeConfirmationSend,
        failConfirmationSend: repository.failConfirmationSend,
      };
      const edited = [];
      const telegram = {
        async editMessage(service, chatId, messageId, html) {
          edited.push({ service, chatId, messageId, html });
        },
        async sendMessage() { throw new Error('existing shared message must be edited'); },
      };
      assert.deepEqual((await runScheduledConfirmations(workerDb, telegram, 1)).sort(), expected);
      assert.equal(edited.length, 1);
      assert.equal(edited[0].messageId, 701);
      assert.equal(edited[0].service, 'PSA');
      let lastPosition = -1;
      for (const heading of ['Mon 14 Dec', 'Tue 15 Dec', 'Wed 16 Dec', 'Thu 17 Dec',
        'Fri 18 Dec', 'Sat 19 Dec', 'Sun 20 Dec']) {
        const position = edited[0].html.indexOf(`<b>${heading}</b>`);
        assert.ok(position > lastPosition, `${heading} must occur in date order`);
        lastPosition = position;
      }
      const completed = persistedState();
      assert.ok(completed.every((row) => row.status === 'updated'
        && Number(row.telegram_message_id) === 701
        && row.message_text === edited[0].html));
      assert.deepEqual(definitions(), versionedDefinitions);

      // Optional database rollback is different from app rollback: only this
      // targeted script removes v2. The old RPCs and all rows must survive.
      query(readFileSync(join(__dirname, '..', 'supabase', 'rollback',
        '202612020001_version_weekly_confirmation_functions.down.sql'), 'utf8'));
      assert.ok(signatures.every((signature) => !exists(signature)));
      assert.ok(legacySignatures.every(exists));
      assert.deepEqual(persistedState(), completed);
      assert.deepEqual(rows(`select id from weekly_confirmation_batch(
        '${sunday.confirmation}')`).map((row) => row.id).sort(), expected);
      await assert.rejects(() => repository.claimDueConfirmations(1), /claim_due_confirmations_v2/,
        'the new app must fail closed when its v2 RPC has been removed');

      const forward = readFileSync(join(directory, versionedMigration), 'utf8');
      query(forward);
      query(forward);
      assert.ok(signatures.every(exists));
      assert.deepEqual(definitions(), versionedDefinitions);
      assert.deepEqual(persistedState(), completed,
        'reapplying the additive migration must not rewrite a delivered week');
      assert.deepEqual(persistedBatchIds(), expected);
    }
  } finally {
    for (const session of sessions) session.kill();
    docker('dropdb', '-U', 'postgres', '--force', database);
  }
});

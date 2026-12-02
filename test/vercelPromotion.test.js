'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createVercelReader, waitForPromotion, waitForRollback } = require('../scripts/ci/vercel-promotion');

const previousId = 'dpl_previous';
const stagedId = 'dpl_staged';
const unrelatedId = 'dpl_unrelated';

function snapshot(jobStatus, alias, type = 'promote', target) {
  return {
    request: {
      type,
      jobStatus,
      toDeploymentId: target ?? (type === 'promote' ? stagedId : previousId),
    },
    alias,
  };
}

// Each virtual poll sees the operation and alias at the same point in time.
function observe(snapshots) {
  let index = 0;
  return {
    previousId,
    stagedId,
    attempts: snapshots.length,
    readRequest: async () => snapshots[index].request,
    readAliasId: async () => snapshots[index].alias,
    pause: async () => { index = Math.min(index + 1, snapshots.length - 1); },
  };
}

test('a timed-out promotion can switch traffic after the first recovery observation', async () => {
  const observations = observe([
    snapshot('pending', previousId),
    snapshot('in-progress', previousId),
    snapshot('succeeded', previousId),
    snapshot('succeeded', stagedId),
  ]);
  assert.equal(await waitForPromotion({ ...observations, recovery: true }), 'staged');
});

test('recovery cannot clear an unresolved promotion just because the previous deployment is live', async () => {
  await assert.rejects(waitForPromotion({
    ...observe([snapshot('pending', previousId), snapshot('in-progress', previousId)]),
    recovery: true,
  }));
});

test('the happy path requires a completed promotion of this candidate and its live alias', async () => {
  assert.equal(await waitForPromotion(observe([
    snapshot('pending', stagedId),
    snapshot('succeeded', stagedId),
  ])), 'staged');
  await assert.rejects(waitForPromotion(observe([snapshot('pending', stagedId)])));
  await assert.rejects(waitForPromotion(observe([snapshot('succeeded', previousId)])));
});

test('terminal failed promotions are classified by the alias only during recovery', async () => {
  for (const jobStatus of ['failed', 'skipped']) {
    for (const [alias, expected] of [[previousId, 'previous'], [stagedId, 'staged']]) {
      const observed = snapshot(jobStatus, alias);
      await assert.rejects(waitForPromotion(observe([observed])));
      assert.equal(await waitForPromotion({ ...observe([observed]), recovery: true }), expected);
    }
  }
});

test('unrelated or unavailable promotion evidence cannot clear recovery', async () => {
  const cases = [
    snapshot('succeeded', unrelatedId),
    snapshot('failed', previousId, 'promote', unrelatedId),
    snapshot('failed', previousId, 'rollback', stagedId),
    { request: null, alias: previousId },
  ];
  for (const observed of cases) {
    await assert.rejects(waitForPromotion({ ...observe([observed]), recovery: true }));
  }
});

test('a terminal response from an earlier promotion of the same deployment cannot clear a new request', async () => {
  const old = snapshot('failed', previousId);
  old.request.requestedAt = 100;
  const fresh = snapshot('succeeded', stagedId);
  fresh.request.requestedAt = 101;
  await assert.rejects(waitForPromotion({
    ...observe([old]), afterRequestedAt: 100, recovery: true,
  }));
  assert.equal(await waitForPromotion({
    ...observe([old, fresh]), afterRequestedAt: 100, recovery: true,
  }), 'staged');
});

test('rollback requires a successful rollback operation and a live alias pointing to the previous ID', async () => {
  await waitForRollback(observe([
    snapshot('in-progress', stagedId, 'rollback'),
    snapshot('succeeded', stagedId, 'rollback'),
    snapshot('succeeded', previousId, 'rollback'),
  ]));
  const incomplete = [
    snapshot('in-progress', previousId, 'rollback'),
    snapshot('failed', previousId, 'rollback'),
    snapshot('succeeded', previousId, 'rollback', unrelatedId),
    snapshot('succeeded', previousId, 'promote', previousId),
    snapshot('succeeded', stagedId, 'rollback'),
    snapshot('succeeded', unrelatedId, 'rollback'),
  ];
  for (const observed of incomplete) {
    await assert.rejects(waitForRollback(observe([observed])));
  }
});

test('an unavailable operation API or alias API cannot confirm recovery', async () => {
  const unavailable = async () => { throw new Error('fixture API unavailable'); };
  for (const method of ['readRequest', 'readAliasId']) {
    await assert.rejects(waitForPromotion({
      ...observe([snapshot('failed', previousId)]),
      [method]: unavailable,
      recovery: true,
    }));
    await assert.rejects(waitForRollback({
      ...observe([snapshot('succeeded', previousId, 'rollback')]),
      [method]: unavailable,
    }));
  }
});

const readerEnv = {
  LIVE_URL: 'https://live.example.test',
  STAGED_URL: 'https://staged.example.test',
  VERCEL_PROJECT_ID: 'prj_fixture',
  VERCEL_ORG_ID: 'team_fixture',
  VERCEL_TOKEN: 'offline-fixture',
};

test('the reader correlates requests, aliases and deployments within the configured Vercel project', async () => {
  const request = snapshot('succeeded', stagedId).request;
  const calls = [];
  const projectId = readerEnv.VERCEL_PROJECT_ID;
  const resources = {
    '/v9/projects/prj_fixture': { id: projectId, lastAliasRequest: request },
    '/v4/aliases/live.example.test': { alias: 'live.example.test', projectId, deploymentId: previousId },
    '/v13/deployments/staged.example.test': { url: 'staged.example.test', projectId, id: stagedId, target: 'production' },
  };
  const reader = createVercelReader(readerEnv, async (url, options) => {
    assert.equal(url.origin, 'https://api.vercel.com');
    assert.equal(url.searchParams.get('teamId'), 'team_fixture');
    assert.equal(options.redirect, 'error');
    const resource = resources[url.pathname];
    assert.ok(resource, 'expected a known read-only endpoint');
    calls.push(url);
    return { ok: true, json: async () => resource };
  });
  assert.equal(await reader.readRequest(), request);
  assert.equal(await reader.readAliasId(), previousId);
  assert.equal(await reader.readStagedId(), stagedId);
  assert.equal(calls[0].searchParams.get('rollbackInfo'), 'true');
  assert.equal(calls[1].searchParams.get('projectId'), projectId);
});

test('a wrong project, alias, environment or unsuccessful lookup cannot identify a release', async () => {
  const projectId = readerEnv.VERCEL_PROJECT_ID;
  const staged = { id: stagedId, projectId, url: 'staged.example.test', target: 'production' };
  for (const [method, resource] of [
    ['readRequest', { id: 'prj_other' }],
    ['readRequest', { id: projectId, rollingRelease: { enabled: true } }],
    ['readAliasId', { alias: 'foreign.example.test', projectId, deploymentId: previousId }],
    ['readAliasId', { alias: 'live.example.test', projectId: 'prj_other', deploymentId: previousId }],
    ['readStagedId', { ...staged, target: 'preview' }],
    ['readStagedId', { ...staged, projectId: 'prj_other' }],
    ['readStagedId', { ...staged, url: 'foreign.example.test' }],
    ['readStagedId', { ...staged, id: null }],
  ]) {
    const reader = createVercelReader(readerEnv, async () => ({ ok: true, json: async () => resource }));
    await assert.rejects(reader[method]());
  }
  const offline = createVercelReader(readerEnv, async () => ({ ok: false, status: 503 }));
  await assert.rejects(offline.readRequest(), /503/);
});

'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { assertReleaseReview, verifyReleaseReview } =
  require('../scripts/ci/verify-release-review');

const sha = 'a'.repeat(40);
const repository = 'Kishore423/gtrsg-poll-bot';
const expected = { repository, sha };
const approval = {
  state: 'APPROVED',
  author: { __typename: 'User', login: 'natalielim2911' },
  commit: { oid: sha },
};

function pr(changes = {}) {
  return {
    state: 'OPEN', isDraft: false,
    baseRefName: 'main', headRefName: 'dev', headRefOid: sha,
    reviewDecision: 'APPROVED', author: { login: 'Kishore423' },
    baseRepository: { nameWithOwner: repository },
    headRepository: { nameWithOwner: repository },
    latestOpinionatedReviews: {
      pageInfo: { hasNextPage: false }, nodes: [approval],
    },
    ...changes,
  };
}

test('accepts an eligible human approval on the exact tested SHA', () => {
  assert.doesNotThrow(() => assertReleaseReview(pr(), expected));
});

test('denies changed PR identity, state, or GitHub approval decision', async (t) => {
  for (const [name, change] of Object.entries({
    closed: { state: 'CLOSED' },
    draft: { isDraft: true },
    wrongBase: { baseRefName: 'staging' },
    wrongHead: { headRefName: 'feature' },
    fork: { headRepository: { nameWithOwner: 'other/gtrsg-poll-bot' } },
    staleHead: { headRefOid: 'b'.repeat(40) },
    noDecision: { reviewDecision: 'REVIEW_REQUIRED' },
  })) {
    await t.test(name, () => assert.throws(() => assertReleaseReview(pr(change), expected)));
  }
});

test('denies a PR author, bot, or old-SHA approval', async (t) => {
  for (const [name, change] of Object.entries({
    author: { author: { __typename: 'User', login: 'Kishore423' } },
    bot: { author: { __typename: 'Bot', login: 'natalielim2911' } },
    stale: { commit: { oid: 'b'.repeat(40) } },
    changed: { state: 'CHANGES_REQUESTED' },
  })) {
    await t.test(name, () => assert.throws(() => assertReleaseReview(pr({
      latestOpinionatedReviews: {
        pageInfo: { hasNextPage: false }, nodes: [{ ...approval, ...change }],
      },
    }), expected), /no eligible human/));
  }
});

test('fails closed if opinionated reviews are truncated', () => {
  assert.throws(() => assertReleaseReview(pr({ latestOpinionatedReviews: {
    pageInfo: { hasNextPage: true }, nodes: [approval],
  } }), expected), /incomplete/);
});

test('validates runner inputs before invoking gh', () => {
  const env = {
    GH_TOKEN: 'offline-fixture', GITHUB_REPOSITORY: repository,
    GITHUB_SHA: sha, RELEASE_PR: '42; echo unsafe',
  };
  assert.throws(() => verifyReleaseReview(env), /positive PR number/);
  assert.throws(() => verifyReleaseReview({ ...env, GH_TOKEN: '' }), /GH_TOKEN is required/);
});

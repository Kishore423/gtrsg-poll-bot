'use strict';

const { execFileSync } = require('node:child_process');

const APPROVERS = new Set(['kishore423', 'natalielim2911']);
const QUERY = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    state isDraft baseRefName headRefName headRefOid reviewDecision
    author{login} baseRepository{nameWithOwner} headRepository{nameWithOwner}
    latestOpinionatedReviews(first:100){
      pageInfo{hasNextPage}
      nodes{state author{__typename login} commit{oid}}
    }
  }}
}`;

function assertReleaseReview(pr, { repository, sha }) {
  if (!pr || pr.state !== 'OPEN' || pr.isDraft !== false) {
    throw new Error('release PR must be open and ready for review');
  }
  if (pr.baseRefName !== 'main' || pr.headRefName !== 'dev' ||
      pr.baseRepository?.nameWithOwner !== repository ||
      pr.headRepository?.nameWithOwner !== repository) {
    throw new Error('release PR must be same-repository dev to main');
  }
  if (pr.headRefOid?.toLowerCase() !== sha.toLowerCase()) {
    throw new Error('release PR head differs from tested SHA');
  }
  if (pr.reviewDecision !== 'APPROVED') {
    throw new Error('GitHub review decision is not APPROVED');
  }
  const latest = pr.latestOpinionatedReviews;
  if (!latest || latest.pageInfo?.hasNextPage !== false || !Array.isArray(latest.nodes)) {
    throw new Error('latest opinionated reviews are incomplete');
  }
  const author = pr.author?.login?.toLowerCase();
  if (!author || !latest.nodes.some((review) =>
    review?.state === 'APPROVED' &&
    review.author?.__typename === 'User' &&
    APPROVERS.has(review.author.login?.toLowerCase()) &&
    review.author.login.toLowerCase() !== author &&
    review.commit?.oid?.toLowerCase() === sha.toLowerCase())) {
    throw new Error('no eligible human approved this exact commit');
  }
}

function verifyReleaseReview(env = process.env) {
  if (!env.GH_TOKEN) throw new Error('GH_TOKEN is required');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY || '')) {
    throw new Error('GITHUB_REPOSITORY must be owner/repo');
  }
  if (!/^[a-fA-F0-9]{40}$/.test(env.GITHUB_SHA || '')) {
    throw new Error('GITHUB_SHA must be a commit SHA');
  }
  if (!/^[1-9][0-9]*$/.test(env.RELEASE_PR || '') ||
      !Number.isSafeInteger(Number(env.RELEASE_PR))) {
    throw new Error('RELEASE_PR must be a positive PR number');
  }
  const [owner, repo] = env.GITHUB_REPOSITORY.split('/');
  const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`,
    '-f', `repo=${repo}`, '-F', `number=${env.RELEASE_PR}`];
  const output = execFileSync('gh', args, {
    encoding: 'utf8', env, timeout: 15000, maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const response = JSON.parse(output);
  if (response.errors?.length) throw new Error('GitHub GraphQL returned errors');
  assertReleaseReview(response.data?.repository?.pullRequest,
    { repository: env.GITHUB_REPOSITORY, sha: env.GITHUB_SHA });
  return Number(env.RELEASE_PR);
}

if (require.main === module) {
  try {
    const number = verifyReleaseReview();
    console.log(`Release PR #${number} has a qualifying approval for this commit.`);
  } catch (error) {
    console.error(`Release review rejected: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { assertReleaseReview, verifyReleaseReview };

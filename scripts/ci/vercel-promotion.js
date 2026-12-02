'use strict';

const { appendFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

const terminal = new Set(['succeeded', 'failed', 'skipped']);

function createVercelReader(env, fetchImpl = fetch) {
  const { VERCEL_TOKEN: token, VERCEL_PROJECT_ID: projectId, VERCEL_ORG_ID: orgId } = env;
  const liveHost = new URL(env.LIVE_URL).hostname;
  const stagedHost = new URL(env.STAGED_URL).hostname;
  if (!token || !projectId || !orgId) throw new Error('Missing Vercel project configuration');

  async function get(path, params) {
    const url = new URL(path, 'https://api.vercel.com');
    url.search = new URLSearchParams(params).toString();
    if (orgId.startsWith('team_')) url.searchParams.set('teamId', orgId);
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000), redirect: 'error', cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Vercel lookup failed: HTTP ${response.status}`);
    return response.json();
  }
  function deploymentId(id) {
    if (!/^dpl_[a-zA-Z0-9]+$/.test(id)) throw new Error('Missing deployment ID');
    return id;
  }
  return {
    async readRequest() {
      // Vercel CLI's promotion status uses rollbackInfo to include lastAliasRequest.
      const project = await get(`/v9/projects/${encodeURIComponent(projectId)}`, { rollbackInfo: 'true' });
      if (project.id !== projectId || project.rollingRelease?.enabled) {
        throw new Error('Expected the configured project with direct production promotions');
      }
      return project.lastAliasRequest ?? null;
    },
    async readAliasId() {
      const alias = await get(`/v4/aliases/${liveHost}`, { projectId });
      if (alias.alias !== liveHost || alias.projectId !== projectId) {
        throw new Error('Live alias does not belong to the configured project');
      }
      return deploymentId(alias.deploymentId ?? alias.deployment?.id);
    },
    async readStagedId() {
      const deployment = await get(`/v13/deployments/${stagedHost}`);
      if (deployment.url !== stagedHost || deployment.projectId !== projectId || deployment.target !== 'production') {
        throw new Error('Expected the staged production deployment in the configured project');
      }
      return deploymentId(deployment.id);
    },
  };
}

// A CLI response or alias read alone cannot distinguish a completed request
// from one still queued at Vercel. Correlate both reads with this release.
async function waitForOperation(type, {
  readRequest, readAliasId, previousId, stagedId, afterRequestedAt,
  recovery = false, attempts = 120, pause = () => delay(5000),
}) {
  const isPromotion = type === 'promote';
  const targetId = isPromotion ? stagedId : previousId;
  let observation = 'No matching terminal operation';
  const deadline = Date.now() + 10 * 60 * 1000;
  for (let i = 0; i < attempts && Date.now() < deadline; i++) {
    if (i > 0) await pause();
    let request, aliasId;
    try {
      request = await readRequest();
      aliasId = await readAliasId();
    } catch (error) {
      observation = error.message;
      continue;
    }
    if (aliasId !== previousId && aliasId !== stagedId) {
      throw new Error('Unresolved: live alias points to an unrelated deployment; operator intervention required');
    }
    if (request?.type !== type || request.toDeploymentId !== targetId ||
        (afterRequestedAt !== undefined && !(request.requestedAt > afterRequestedAt))) {
      observation = 'No matching alias request for this release';
      continue;
    }
    observation = `last matching request ${request.jobStatus}, live alias ${aliasId}`;
    if (!terminal.has(request.jobStatus)) continue;
    if (request.jobStatus === 'succeeded') {
      if (aliasId === targetId) return isPromotion ? 'staged' : 'previous';
      continue; // Allow the live alias view to catch up with the job result.
    }
    if (isPromotion && recovery) return aliasId === stagedId ? 'staged' : 'previous';
    throw new Error(`Vercel ${type} ${request.jobStatus}`);
  }
  throw new Error(`Unresolved Vercel ${type}: ${observation}. Operator reconciliation required before the next production approval.`);
}

const waitForPromotion = options => waitForOperation('promote', options);
const waitForRollback = options => waitForOperation('rollback', options);

async function main(mode, env) {
  const reader = createVercelReader(env);
  if (mode === 'capture') {
    const [previousId, stagedId, request] = await Promise.all([
      reader.readAliasId(), reader.readStagedId(), reader.readRequest(),
    ]);
    if (previousId === stagedId || (request && (!terminal.has(request.jobStatus) ||
        !Number.isSafeInteger(request.requestedAt) || request.toDeploymentId === stagedId))) {
      throw new Error('Cannot start: staged deployment already targeted or an earlier alias operation is unresolved');
    }
    appendFileSync(env.GITHUB_OUTPUT,
      `previous_id=${previousId}\nstaged_id=${stagedId}\nafter=${request?.requestedAt ?? 0}\n`);
    return;
  }
  const { PREVIOUS_ID: previousId, STAGED_ID: stagedId, AFTER_REQUEST: after } = env;
  if (!previousId || !stagedId || previousId === stagedId || !/^\d+$/.test(after)) {
    throw new Error('Missing release operation baseline');
  }
  const options = { ...reader, previousId, stagedId, afterRequestedAt: Number(after) };
  if (mode === 'confirm') await waitForPromotion(options);
  else if (mode === 'recover') console.log(await waitForPromotion({ ...options, recovery: true }));
  else if (mode === 'verify-rollback') await waitForRollback(options);
  else throw new Error('Unknown reconciliation operation');
}

if (require.main === module) {
  main(process.argv[2], process.env).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { createVercelReader, waitForPromotion, waitForRollback };

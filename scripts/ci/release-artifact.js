'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
// Include the build checker and both test directories it visits. git archive
// reads the commit tree, so local credentials and build output stay outside it.
const inputs = ['api', 'public', 'src', 'scripts', 'test', 'e2e', 'package.json',
  'package-lock.json', 'playwright.config.js', 'vercel.json', '.vercelignore'];

function packageCommit(sha, output) {
  execFileSync('git', ['-c', 'core.autocrlf=false', 'archive', '--format=zip',
    '--output', output, sha, '--', ...inputs], { cwd: root });
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const [command, name] = process.argv.slice(2);
  if (!['package', 'smoke'].includes(command) || !name || path.extname(name) !== '.zip') {
    throw new Error('Usage: node scripts/ci/release-artifact.js package|smoke <file.zip>');
  }
  const archive = path.resolve(name);
  const sha = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (process.env.GITHUB_SHA) assert.equal(sha, process.env.GITHUB_SHA, 'checkout differs from the event SHA');
  if (command === 'package') {
    packageCommit(sha, archive);
    console.log(`Packaged ${sha} as ${archive}`);
    return;
  }

  const scratch = mkdtempSync(path.join(tmpdir(), 'gtrsg-release-smoke-'));
  try {
    // Refuse a stale or modified ZIP before extracting or executing it. Both
    // CI stages create and test their respective archives on the same runner.
    const reference = path.join(scratch, 'expected.zip');
    packageCommit(sha, reference);
    assert.equal(await sha256(archive), await sha256(reference), 'ZIP differs from the checked-out commit');
    if (process.platform === 'win32') {
      execFileSync('tar.exe', ['-xf', archive, '-C', scratch]);
    } else {
      execFileSync('unzip', ['-q', archive, '-d', scratch]);
    }

    // npm ci already installed these dependencies in the checkout. Load only
    // those modules from there; require the server and its assets from the ZIP.
    const lock = (dir) => JSON.parse(readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
    assert.deepEqual(lock(scratch), lock(root), 'install dependencies from the archived lockfile');
    const env = {
      NODE_PATH: path.join(root, 'node_modules'),
      NODE_ENV: 'test',
      DB_DRIVER: 'memory',
      CRON_SECRET: randomUUID(),
    };
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
    execFileSync(process.execPath, [path.join(scratch, 'scripts/ci/probe-release.js')], {
      cwd: scratch, env, stdio: 'inherit', timeout: 30000,
    });
    console.log(`Release ZIP smoke passed for ${sha}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });

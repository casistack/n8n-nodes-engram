const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

function digest(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function install(nodes, tarball) {
  fs.mkdirSync(nodes, { recursive: true });
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefix', nodes, tarball], {
    stdio: 'inherit',
    timeout: 8 * 60 * 1000,
  });
}

function provision(nodes) {
  const { ENGRAM_TEST_PACKAGE: tarball, ENGRAM_NATIVE_SEED: seed } = process.env;
  if (!seed) return install(nodes, tarball);
  assert.equal(digest(tarball), fs.readFileSync(path.join(seed, 'sha256'), 'utf8'));
  assert.ok(!fs.existsSync(nodes));
  fs.cpSync(path.join(seed, 'nodes'), nodes, {
    recursive: true,
    verbatimSymlinks: true,
    errorOnExist: true,
    force: false,
  });
  // Keep case evidence but discard this case's disposable dependency tree.
  process.on('exit', () => fs.rmSync(nodes, { recursive: true, force: true }));
}

module.exports = { digest, install, provision };

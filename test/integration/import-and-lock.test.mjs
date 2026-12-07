// Hermetic integration tests for `scripts/import-tidas-spec-source.mjs` and
// `scripts/spec/update-schema-lock.mjs`.
//
// Both scripts resolve their target root from `import.meta.url`, so each test
// copies the script and its library into a disposable fixture directory (with a
// read-only symlink to the repository's `node_modules` for dev-only `yaml`),
// proving the real CLI entrypoints end-to-end without touching the reviewed
// checkout.

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { formatJson, sha256Hex } from '../../scripts/spec/lib/core.mjs';
import { verifyCandidate } from '../../scripts/spec/lib/verify.mjs';
import {
  REPO_ROOT,
  cleanupTempRoots,
  makeFixtureRoot,
  makeTempRoot,
  readFixtureJson,
  snapshotTree,
  writeFixtureJson,
} from '../helpers/fixture.mjs';

test.after(cleanupTempRoots);

function gitEnv() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
  };
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function linkNodeModules(targetRoot) {
  symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(targetRoot, 'node_modules'), 'dir');
}

/**
 * Create a disposable local source Git repository with a pinned commit, a later
 * HEAD commit that alters the same paths, and dirty working-tree edits so tests
 * prove `import-tidas-spec-source.mjs` reads strictly from the pinned commit.
 */
function makeSourceGitRepo() {
  const sourceRepo = makeTempRoot('tidas-spec-source-git-');
  git(sourceRepo, ['init', '--quiet', '--initial-branch=main']);

  const licenseBytes = Buffer.from('MIT License\nCopyright (c) 2026 TianGong LCA\n', 'utf8');
  const enBytes = Buffer.from('{\n  "$schema": "http://json-schema.org/draft-07/schema#",\n  "title": "Pinned EN"\n}\n', 'utf8');
  const zhBytes = Buffer.from('{\n  "$schema": "http://json-schema.org/draft-07/schema#",\n  "title": "Pinned ZH"\n}\n', 'utf8');

  writeFileSync(path.join(sourceRepo, 'LICENSE'), licenseBytes);
  mkdirSync(path.join(sourceRepo, 'assets/tidas/schemas'), { recursive: true });
  mkdirSync(path.join(sourceRepo, 'assets/tidas/schemas_zh'), { recursive: true });
  writeFileSync(path.join(sourceRepo, 'assets/tidas/schemas/sample.json'), enBytes);
  writeFileSync(path.join(sourceRepo, 'assets/tidas/schemas_zh/sample.json'), zhBytes);

  git(sourceRepo, ['add', '--all']);
  git(sourceRepo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--message', 'pinned baseline']);
  const pinnedCommit = git(sourceRepo, ['rev-parse', 'HEAD']);

  // Advance HEAD and dirty the working tree so any non-plumbing read would drift.
  writeFileSync(path.join(sourceRepo, 'assets/tidas/schemas/sample.json'), '{"title":"Later HEAD"}\n');
  git(sourceRepo, ['add', '--all']);
  git(sourceRepo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--message', 'later commit']);
  writeFileSync(path.join(sourceRepo, 'assets/tidas/schemas/sample.json'), '{"title":"Dirty worktree"}\n');

  return {
    sourceRepo,
    pinnedCommit,
    licenseSha256: sha256Hex(licenseBytes),
    files: [
      { sourcePath: 'assets/tidas/schemas/sample.json', packagePath: 'assets/tidas/schemas/sample.json', bytes: enBytes, sha256: sha256Hex(enBytes) },
      { sourcePath: 'assets/tidas/schemas_zh/sample.json', packagePath: 'assets/tidas/schemas_zh/sample.json', bytes: zhBytes, sha256: sha256Hex(zhBytes) },
    ],
  };
}

function writeImportManifest(targetRoot, { commit, licenseSha256, files }) {
  const lines = [
    'version: 1',
    'sourceRepoId: tidas-toolkit',
    'sourceRepoCanonicalUrl: https://github.com/tiangong-lca/tidas-toolkit',
    `sourceCommit: "${commit}"`,
    'sourceCommitRef: main',
    'sourceLicensePath: LICENSE',
    `sourceLicenseSha256: "${licenseSha256}"`,
    'sourceLicenseNotice: MIT, Copyright (c) 2026 TianGong LCA',
    'excludedSourcePaths:',
    '  - assets/tidas/methodologies/runtime_rulesets.json',
    'files:',
    ...files.flatMap((file) => [
      `  - sourcePath: ${file.sourcePath}`,
      `    packagePath: ${file.packagePath}`,
      `    sha256: "${file.sha256}"`,
    ]),
    '',
  ];
  writeFileSync(path.join(targetRoot, 'source-import.yaml'), lines.join('\n'));
}

function makeImportFixture({ commit, licenseSha256, files }) {
  const destRoot = makeTempRoot('tidas-spec-import-dest-');
  cpSync(path.join(REPO_ROOT, 'package.json'), path.join(destRoot, 'package.json'));
  mkdirSync(path.join(destRoot, 'scripts'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'scripts/import-tidas-spec-source.mjs'), path.join(destRoot, 'scripts/import-tidas-spec-source.mjs'));
  cpSync(path.join(REPO_ROOT, 'scripts/spec'), path.join(destRoot, 'scripts/spec'), { recursive: true });
  linkNodeModules(destRoot);
  writeImportManifest(destRoot, { commit, licenseSha256, files });
  return destRoot;
}

function runImportScript(destRoot, args) {
  return spawnSync(process.execPath, [path.join(destRoot, 'scripts/import-tidas-spec-source.mjs'), ...args], {
    cwd: destRoot,
    encoding: 'utf8',
  });
}

function makeLockScriptFixture() {
  const root = makeFixtureRoot();
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'scripts/spec'), path.join(root, 'scripts/spec'), { recursive: true });
  linkNodeModules(root);
  return root;
}

function runUpdateSchemaLock(root) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/spec/update-schema-lock.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
}

// ---------------------------------------------------------------------------
// scripts/import-tidas-spec-source.mjs
// ---------------------------------------------------------------------------

test('import-tidas-spec-source CLI handles --help and invalid arguments cleanly', () => {
  const source = makeSourceGitRepo();
  const destRoot = makeImportFixture({
    commit: source.pinnedCommit,
    licenseSha256: source.licenseSha256,
    files: source.files,
  });

  const help = runImportScript(destRoot, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/import-tidas-spec-source\.mjs/);

  const missingRepo = runImportScript(destRoot, ['--check']);
  assert.equal(missingRepo.status, 2);
  assert.match(missingRepo.stderr, /--source-repo is required/);

  const unknownArg = runImportScript(destRoot, ['--source-repo', source.sourceRepo, '--bogus']);
  assert.equal(unknownArg.status, 2);
  assert.match(unknownArg.stderr, /unknown argument --bogus/);
});

test('import-tidas-spec-source imports exact blobs from pinned commit, checks drift, and is idempotent', () => {
  const beforeRepo = snapshotTree(REPO_ROOT);
  const source = makeSourceGitRepo();
  const destRoot = makeImportFixture({
    commit: source.pinnedCommit,
    licenseSha256: source.licenseSha256,
    files: source.files,
  });

  // 1. `--check` fails cleanly when destination files are missing and writes nothing.
  const checkMissing = runImportScript(destRoot, ['--source-repo', source.sourceRepo, '--check', '--json']);
  assert.equal(checkMissing.status, 1);
  const missingSummary = JSON.parse(checkMissing.stdout);
  assert.equal(missingSummary.mode, 'check');
  assert.equal(missingSummary.written, 0);
  assert.equal(missingSummary.mismatched.length, 2);
  assert.ok(missingSummary.mismatched.every((entry) => entry.actual === 'missing'));
  assert.equal(existsSync(path.join(destRoot, 'assets/tidas/schemas/sample.json')), false);

  // 2. Import writes the exact blobs at `pinnedCommit` (ignoring later HEAD and dirty worktree).
  const imported = runImportScript(destRoot, ['--source-repo', source.sourceRepo, '--json']);
  assert.equal(imported.status, 0, imported.stderr);
  const importSummary = JSON.parse(imported.stdout);
  assert.equal(importSummary.mode, 'import');
  assert.equal(importSummary.sourceCommit, source.pinnedCommit);
  assert.equal(importSummary.written, 2);
  assert.equal(importSummary.unchanged, 0);
  assert.deepEqual(importSummary.mismatched, []);
  for (const file of source.files) {
    assert.deepEqual(readFileSync(path.join(destRoot, file.packagePath)), file.bytes);
  }

  // 3. `--check` passes once files match, and re-import is an idempotent no-op.
  const checkClean = runImportScript(destRoot, ['--source-repo', source.sourceRepo, '--check', '--json']);
  assert.equal(checkClean.status, 0, checkClean.stderr);
  const cleanSummary = JSON.parse(checkClean.stdout);
  assert.equal(cleanSummary.unchanged, 2);
  assert.deepEqual(cleanSummary.mismatched, []);

  const reimport = runImportScript(destRoot, ['--source-repo', source.sourceRepo, '--json']);
  assert.equal(reimport.status, 0, reimport.stderr);
  const reimportSummary = JSON.parse(reimport.stdout);
  assert.equal(reimportSummary.written, 0);
  assert.equal(reimportSummary.unchanged, 2);

  // 4. Local drift is reported by `--check` without mutating disk, and restored by re-import.
  const targetPath = path.join(destRoot, 'assets/tidas/schemas/sample.json');
  writeFileSync(targetPath, '{"title":"Drifted"}\n');
  const checkDrift = runImportScript(destRoot, ['--source-repo', source.sourceRepo, '--check', '--json']);
  assert.equal(checkDrift.status, 1);
  const driftSummary = JSON.parse(checkDrift.stdout);
  assert.equal(driftSummary.mismatched.length, 1);
  assert.equal(driftSummary.mismatched[0].path, 'assets/tidas/schemas/sample.json');
  assert.equal(readFileSync(targetPath, 'utf8'), '{"title":"Drifted"}\n', '--check must not write');

  const restored = runImportScript(destRoot, ['--source-repo', source.sourceRepo, '--json']);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).written, 1);
  assert.deepEqual(readFileSync(targetPath), source.files[0].bytes);

  assert.deepEqual(snapshotTree(REPO_ROOT), beforeRepo, 'import tests must not touch the reviewed checkout');
});

test('import-tidas-spec-source rejects a source hash mismatch and an absent pinned commit', () => {
  const source = makeSourceGitRepo();

  // Tampered expected sha256 in source-import.yaml must fail and refuse to write the file.
  const tamperedDest = makeImportFixture({
    commit: source.pinnedCommit,
    licenseSha256: source.licenseSha256,
    files: [
      { ...source.files[0], sha256: '0'.repeat(64) },
      source.files[1],
    ],
  });
  const tampered = runImportScript(tamperedDest, ['--source-repo', source.sourceRepo, '--json']);
  assert.equal(tampered.status, 1);
  const tamperedSummary = JSON.parse(tampered.stdout);
  assert.equal(tamperedSummary.mismatched.length, 1);
  assert.equal(tamperedSummary.mismatched[0].path, source.files[0].sourcePath);
  assert.equal(existsSync(path.join(tamperedDest, source.files[0].packagePath)), false);

  // An unknown commit SHA must fail closed rather than falling back to HEAD or a branch.
  const missingCommitDest = makeImportFixture({
    commit: 'f'.repeat(40),
    licenseSha256: source.licenseSha256,
    files: source.files,
  });
  const missingCommit = runImportScript(missingCommitDest, ['--source-repo', source.sourceRepo, '--check']);
  assert.equal(missingCommit.status, 1);
  assert.match(missingCommit.stderr, /SOURCE_GIT/);
});

// ---------------------------------------------------------------------------
// scripts/spec/update-schema-lock.mjs
// ---------------------------------------------------------------------------

test('update-schema-lock is byte-identical on unchanged reviewed schemas and leaves other artifacts untouched', () => {
  const beforeRepo = snapshotTree(REPO_ROOT);
  const root = makeLockScriptFixture();
  const lockPath = path.join(root, 'assets/tidas/schema.lock.json');
  const lockBefore = readFileSync(lockPath);
  const manifestBefore = readFileSync(path.join(root, 'spec-manifest.json'));

  const result = runUpdateSchemaLock(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'assets/tidas/schema.lock.json updated');
  assert.deepEqual(readFileSync(lockPath), lockBefore, 'lock must remain byte-identical when schemas are unchanged');
  assert.deepEqual(readFileSync(path.join(root, 'spec-manifest.json')), manifestBefore, 'lock script must not touch spec-manifest.json');
  assert.deepEqual(snapshotTree(REPO_ROOT), beforeRepo, 'lock script tests must not touch the reviewed checkout');
});

test('update-schema-lock resolves LOCK_STALE after an approved schema constraint edit', () => {
  const root = makeLockScriptFixture();
  const enRel = 'assets/tidas/schemas/tidas_contacts.json';
  const zhRel = 'assets/tidas/schemas_zh/tidas_contacts.json';
  const lockBefore = readFixtureJson(root, 'assets/tidas/schema.lock.json');

  for (const relative of [enRel, zhRel]) {
    const schema = readFixtureJson(root, relative);
    schema.properties.updatedLockProbe = { type: 'string', minLength: 1 };
    writeFixtureJson(root, relative, schema);
  }

  // Before regenerating the lock, identity verification reports LOCK_STALE.
  const stale = verifyCandidate({ repoRoot: root, stages: ['identity'] });
  assert.ok(
    stale.diagnostics.errors.some((item) => item.code.endsWith('/LOCK_STALE')),
    `expected LOCK_STALE before updating lock, got ${stale.diagnostics.errors.map((item) => item.code).join(', ')}`,
  );

  // Run the real script to regenerate only `assets/tidas/schema.lock.json`.
  const updated = runUpdateSchemaLock(root);
  assert.equal(updated.status, 0, updated.stderr);
  const lockText = readFileSync(path.join(root, 'assets/tidas/schema.lock.json'), 'utf8');
  const lockAfter = JSON.parse(lockText);
  assert.equal(lockText, formatJson(lockAfter), 'updated lock must use canonical JSON formatting');
  assert.notEqual(
    lockAfter.translationPairs.files['tidas_contacts.json'].contractSha256,
    lockBefore.translationPairs.files['tidas_contacts.json'].contractSha256,
    'constraint change must update contractSha256',
  );
  assert.equal(
    lockAfter.schemaSets.en.files['tidas_contacts.json'].contractSha256,
    lockAfter.schemaSets.zh.files['tidas_contacts.json'].contractSha256,
  );

  // After regenerating the lock, identity/schema-lock passes cleanly.
  const verified = verifyCandidate({ repoRoot: root, stages: ['identity'] });
  assert.equal(
    verified.diagnostics.errors.some((item) => item.code.includes('schema-lock')),
    false,
    `expected schema-lock to pass after update, got ${JSON.stringify(verified.diagnostics.errors)}`,
  );
});

test('update-schema-lock preserves contractSha256 for a localized-only description edit', () => {
  const root = makeLockScriptFixture();
  const zhRel = 'assets/tidas/schemas_zh/tidas_contacts.json';
  const lockBefore = readFixtureJson(root, 'assets/tidas/schema.lock.json');

  const zhSchema = readFixtureJson(root, zhRel);
  zhSchema.description = '仅修改本地化描述以验证合同哈希不变';
  writeFixtureJson(root, zhRel, zhSchema);

  const updated = runUpdateSchemaLock(root);
  assert.equal(updated.status, 0, updated.stderr);
  const lockAfter = readFixtureJson(root, 'assets/tidas/schema.lock.json');

  assert.notEqual(
    lockAfter.schemaSets.zh.files['tidas_contacts.json'].contentSha256,
    lockBefore.schemaSets.zh.files['tidas_contacts.json'].contentSha256,
    'localized edit must update zh contentSha256',
  );
  assert.equal(
    lockAfter.schemaSets.zh.files['tidas_contacts.json'].contractSha256,
    lockBefore.schemaSets.zh.files['tidas_contacts.json'].contractSha256,
    'localized-only edit must keep contractSha256 identical',
  );
  assert.equal(
    lockAfter.translationPairs.contractAggregateSha256,
    lockBefore.translationPairs.contractAggregateSha256,
  );
});

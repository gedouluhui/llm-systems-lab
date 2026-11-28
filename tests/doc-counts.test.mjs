import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC_DOCS = ['README.md', 'README.zh-CN.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md'];
const SOURCE_FILES = [
  'scripts/check-doc-counts.mjs',
  'src/version.ts',
  'package.json',
  'package-lock.json',
  ...PUBLIC_DOCS,
];
const BASELINE = Object.freeze({
  typescript: 235,
  web: 23,
  python: 18,
  mutants: 11,
  e2e: 20,
  fixture: 130,
  webFiles: 23,
  stages: 8,
});

function makeReceipt() {
  return {
    ok: true,
    stages: [
      { name: 'build', ok: true, detail: 'tsc exit 0' },
      { name: 'web-build', ok: true, detail: `${BASELINE.webFiles} files, 165822 bytes, CSP present` },
      { name: 'typescript-tests', ok: true, detail: `${BASELINE.webFiles} files, ${BASELINE.typescript}/${BASELINE.typescript} tests passed` },
      { name: 'web-tests', ok: true, detail: `4 files, ${BASELINE.web}/${BASELINE.web} web tests passed` },
      { name: 'python-reference-tests', ok: true, detail: `${BASELINE.python} tests passed` },
      { name: 'fixture-provenance', ok: true, detail: `${BASELINE.fixture} cases, provenance matches` },
      { name: 'source-mutation', ok: true, detail: `${BASELINE.mutants}/${BASELINE.mutants} mutants caught, all 6 required names present` },
      { name: 'packed-artifact', ok: true, detail: 'packed CLI passes in isolation' },
    ],
  };
}

function makeE2e() {
  const names = Array.from({ length: BASELINE.e2e }, (_, index) => `section-${index + 1}`);
  return {
    ok: true,
    full: true,
    requested: names,
    executed: [...names],
    results: names.map((name) => ({ name, ok: true })),
  };
}

function makeFixture() {
  return { cases: Array.from({ length: BASELINE.fixture }, (_, index) => ({ id: index })) };
}

function writeJson(root, relative, value) {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(root, relative) {
  return JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
}

function runChecker(root, ...args) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/check-doc-counts.mjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function requireSuccess(result) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function makeSandbox(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'llm-systems-lab-docs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const relative of SOURCE_FILES) {
    const target = path.join(root, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(path.join(ROOT, relative), target);
  }
  writeJson(root, 'artifacts/verify-receipt.json', makeReceipt());
  writeJson(root, 'artifacts/a2/e2e.json', makeE2e());
  writeJson(root, 'tests/fixtures/reference.json', makeFixture());
  requireSuccess(runChecker(root, '--write'));
  return root;
}

test('version:sync propagates a canonical-only version bump to every public projection', (t) => {
  const root = makeSandbox(t);
  const versionFile = path.join(root, 'src/version.ts');
  writeFileSync(versionFile, readFileSync(versionFile, 'utf8').replace('0.1.0-a1', '0.1.0-a2'));

  const before = PUBLIC_DOCS.map((relative) => readFileSync(path.join(root, relative), 'utf8'));
  const rejected = runChecker(root);
  assert.notEqual(rejected.status, 0, 'check mode must reject a canonical-only version bump');
  assert.deepEqual(
    PUBLIC_DOCS.map((relative) => readFileSync(path.join(root, relative), 'utf8')),
    before,
    'check mode must not rewrite documentation',
  );

  requireSuccess(runChecker(root, '--write'));
  assert.equal(readJson(root, 'package.json').version, '0.1.0-a2');
  assert.equal(readJson(root, 'package-lock.json').version, '0.1.0-a2');
  assert.equal(readJson(root, 'package-lock.json').packages[''].version, '0.1.0-a2');
  for (const relative of PUBLIC_DOCS) {
    const text = readFileSync(path.join(root, relative), 'utf8');
    assert.ok(text.includes('0.1.0-a2'), `${relative} must contain the new canonical version`);
    assert.ok(!text.includes('0.1.0-a1'), `${relative} must not retain the old version`);
  }
  requireSuccess(runChecker(root));
});

test('docs:check rejects a stale count outside the generated evidence block and version:sync repairs it', (t) => {
  const root = makeSandbox(t);
  const readme = path.join(root, 'README.md');
  const source = readFileSync(readme, 'utf8');
  const current = source.match(/# (\d+) tests, including/);
  assert.ok(current, 'the quickstart count fixture must exist');
  const stale = source.replace(current[0], `# ${Number(current[1]) - 1} tests, including`);
  assert.notEqual(stale, source, 'the quickstart count fixture must change');
  writeFileSync(readme, stale);

  const rejected = runChecker(root);
  assert.notEqual(rejected.status, 0, 'a stale quickstart count must fail even when the evidence block is current');
  assert.match(rejected.stderr, /public count claim/i);

  requireSuccess(runChecker(root, '--write'));
  assert.ok(readFileSync(readme, 'utf8').includes(current[0]));
  requireSuccess(runChecker(root));

  const receipt = readJson(root, 'artifacts/verify-receipt.json');
  const stage = receipt.stages.find((entry) => entry.name === 'typescript-tests');
  stage.detail = `${BASELINE.webFiles} files, ${BASELINE.typescript - 2}/${BASELINE.typescript} tests passed; 2 platform-specific skips`;
  writeJson(root, 'artifacts/verify-receipt.json', receipt);
  assert.notEqual(runChecker(root).status, 0, 'platform-specific evidence must refresh the generated block');
  requireSuccess(runChecker(root, '--write'));
  const platformEvidence = readFileSync(readme, 'utf8');
  assert.ok(platformEvidence.includes(`Evidence includes ${BASELINE.typescript - 2}/${BASELINE.typescript} (`));
  assert.ok(platformEvidence.includes('2 platform-specific native-spawn cases skipped on macOS'));
  assert.ok(platformEvidence.includes(`# ${BASELINE.typescript} tests, including`), 'static suite total must remain unchanged');
  requireSuccess(runChecker(root));
});

test('version:sync updates all public claims after receipt counts change', (t) => {
  const root = makeSandbox(t);
  const receipt = readJson(root, 'artifacts/verify-receipt.json');
  const nextCounts = {
    'typescript-tests': [`${BASELINE.typescript}/${BASELINE.typescript} tests passed`, `${BASELINE.typescript + 1}/${BASELINE.typescript + 1} tests passed`],
    'web-tests': [`${BASELINE.web}/${BASELINE.web} web tests passed`, `${BASELINE.web + 1}/${BASELINE.web + 1} web tests passed`],
    'python-reference-tests': [`${BASELINE.python} tests passed`, `${BASELINE.python + 1} tests passed`],
    'source-mutation': [`${BASELINE.mutants}/${BASELINE.mutants} mutants caught`, `${BASELINE.mutants + 1}/${BASELINE.mutants + 1} mutants caught`],
  };
  for (const stage of receipt.stages) {
    if (nextCounts[stage.name]) {
      const [before, after] = nextCounts[stage.name];
      assert.ok(stage.detail.includes(before));
      stage.detail = stage.detail.replace(before, after);
    }
  }
  writeJson(root, 'artifacts/verify-receipt.json', receipt);

  const e2e = readJson(root, 'artifacts/a2/e2e.json');
  const extra = structuredClone(e2e.results.at(-1));
  extra.name = `${extra.name}-extra`;
  e2e.requested.push(extra.name);
  e2e.executed.push(extra.name);
  e2e.results.push(extra);
  writeJson(root, 'artifacts/a2/e2e.json', e2e);

  const rejected = runChecker(root);
  assert.notEqual(rejected.status, 0, 'changed receipt counts must make the old public claims stale');
  requireSuccess(runChecker(root, '--write'));

  const ts = BASELINE.typescript + 1;
  const web = BASELINE.web + 1;
  const python = BASELINE.python + 1;
  const mutants = BASELINE.mutants + 1;
  const e2eCount = BASELINE.e2e + 1;
  const en = readFileSync(path.join(root, 'README.md'), 'utf8');
  const zh = readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8');
  for (const claim of [
    `# ${ts} tests, including the ${BASELINE.fixture}-case`,
    `# ${ts} 个测试，含 ${BASELINE.fixture} 用例`,
    `# ${python} 个 NumPy 自测`,
    `# ${mutants}/${mutants} 变异体被抓住`,
    `${mutants} 个变异体全部被指定测试抓住`,
    `E2E：${e2eCount} 个场景，使用隔离的临时浏览器配置`,
    `# ${e2eCount} browser scenarios`,
    `TypeScript tests (${ts}), web tests (${web} across four files)`,
    `TypeScript 测试（串行，${ts} 个）`,
    `Web 测试（4 个文件、${web} 个用例；`,
    'a twelve-mutant source-mutation check',
    `Evidence includes ${ts}/${ts} TypeScript tests with a ${BASELINE.fixture}-case independent NumPy fixture, ${web}/${web} web tests, ${python}/${python} Python tests, ${mutants}/${mutants} mutants, and ${e2eCount}/${e2eCount} browser E2E sections.`,
  ]) {
    assert.ok(en.includes(claim), `README.md must update public claim: ${claim}`);
  }
  assert.ok(zh.includes(`证据包括 ${ts}/${ts} 项 TypeScript 测试及 ${BASELINE.fixture} 个独立 NumPy fixture 用例、${web}/${web} 项 Web 测试、${python}/${python} 项 Python 测试、${mutants}/${mutants} 个变异体、${e2eCount}/${e2eCount} 个浏览器 E2E 场景`));
  assert.ok(!en.includes(`# ${BASELINE.typescript} tests`));
  assert.ok(!en.includes(`# ${BASELINE.e2e} browser scenarios`));
  assert.ok(!zh.includes(`E2E：${BASELINE.e2e} 个场景`));
  requireSuccess(runChecker(root));
});

test('version:sync derives fixture counts instead of hard-coding them', (t) => {
  const root = makeSandbox(t);
  const fixture = readJson(root, 'tests/fixtures/reference.json');
  fixture.cases.push(structuredClone(fixture.cases[0]));
  writeJson(root, 'tests/fixtures/reference.json', fixture);

  const rejected = runChecker(root);
  assert.notEqual(rejected.status, 0, 'a changed fixture count must make current public claims stale');
  requireSuccess(runChecker(root, '--write'));

  const next = BASELINE.fixture + 1;
  const en = readFileSync(path.join(root, 'README.md'), 'utf8');
  const zh = readFileSync(path.join(root, 'README.zh-CN.md'), 'utf8');
  assert.ok(en.includes(`${next}-case independent NumPy fixture`));
  assert.ok(zh.includes(`${next} 个独立 NumPy fixture 用例`));
  assert.ok(!en.includes(`${BASELINE.fixture}-case independent NumPy fixture`));
  requireSuccess(runChecker(root));
});

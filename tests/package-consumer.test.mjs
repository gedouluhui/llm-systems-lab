import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

function resolveNpm() {
  const candidates = [];
  const execpath = process.env.npm_execpath;
  if (typeof execpath === 'string' && path.basename(execpath) === 'npm-cli.js') {
    candidates.push(execpath);
  }
  const nodeDir = path.dirname(process.execPath);
  candidates.push(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  candidates.push(path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const cli = candidates.find((candidate) => existsSync(candidate));
  if (cli !== undefined) {
    return { command: process.execPath, prefix: [cli] };
  }
  const probe = spawnSync('npm', ['--version'], { encoding: 'utf8', windowsHide: true });
  assert.equal(probe.status, 0, `npm is required for the packed-consumer test:\n${probe.stderr}`);
  return { command: 'npm', prefix: [] };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    encoding: 'utf8',
    timeout: options.timeout ?? 120000,
    windowsHide: true,
    env: options.env ?? process.env,
  });
  assert.equal(
    result.status,
    0,
    `${options.label ?? command} failed (${String(result.error?.code ?? result.status)})\n${result.stderr}\n${result.stdout}`,
  );
  return result;
}

test('a packed tarball works as a typed root-package API in a clean consumer', { timeout: 180000 }, (t) => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'llm-systems-lab-consumer-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const packDirectory = path.join(temporary, 'pack');
  const consumer = path.join(temporary, 'consumer');
  mkdirSync(packDirectory);
  mkdirSync(consumer);

  const npm = resolveNpm();
  const packed = JSON.parse(run(npm.command, [
    ...npm.prefix,
    'pack',
    '--json',
    '--pack-destination',
    packDirectory,
  ], { label: 'npm pack' }).stdout);
  const report = Array.isArray(packed) ? packed[0] : packed;
  assert.equal(typeof report?.filename, 'string', 'npm pack must report a tarball filename');
  const tarball = path.join(packDirectory, report.filename);
  assert.ok(existsSync(tarball), 'npm pack must create the reported tarball');

  writeFileSync(path.join(consumer, 'package.json'), `${JSON.stringify({
    name: 'llm-systems-lab-external-consumer',
    private: true,
    type: 'module',
  }, null, 2)}\n`);
  run(npm.command, [
    ...npm.prefix,
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--offline',
    tarball,
  ], { cwd: consumer, label: 'clean consumer npm install' });

  writeFileSync(path.join(consumer, 'index.mjs'), `
import assert from 'node:assert/strict';
import { FAULTS, LabError, MODEL_SPEC, PagePool, auditAdapter, createDecoderAdapter, createModel, runExperiment } from 'llm-systems-lab';

const report = await runExperiment({ schemaVersion: 1, seed: 7, tokens: [1, 4, 2], fault: 'none' });
assert.equal(report.comparison.passes, true);
assert.equal(report.comparison.firstDivergence, null);
assert.equal(report.comparison.stepsCompared, 3);
assert.equal(report.model.id, MODEL_SPEC.id);
assert.deepEqual(FAULTS, ['none', 'position-offset', 'cache-overwrite', 'mask-current-only', 'no-cache-recompute']);
const error = new LabError('INPUT', 'consumer error');
assert.ok(error instanceof Error);
assert.equal(error.code, 'INPUT');
const snapshot = new PagePool(16, 1).snapshot();
assert.equal(snapshot.capacityTokens, 16);
const adapted = await createDecoderAdapter(createModel(7)).run({
  schemaVersion: 1, seed: 7, tokens: [1, 4, 2], fault: 'none',
});
assert.equal(adapted.steps.length, 3);
assert.equal(adapted.steps[1].fullLogits.length, MODEL_SPEC.vocabSize);
assert.equal(typeof auditAdapter, 'function');
console.log(JSON.stringify({ passes: report.comparison.passes, steps: report.steps.length }));
`);
  const runtime = run(process.execPath, ['index.mjs'], { cwd: consumer, label: 'root import and tiny experiment' });
  assert.deepEqual(JSON.parse(runtime.stdout), { passes: true, steps: 3 });

  writeFileSync(path.join(consumer, 'index.ts'), `
import {
  LabError,
  PagePool,
  auditAdapter,
  createDecoderAdapter,
  createModel,
  runExperiment,
  type AdapterRun,
  type DecoderAdapter,
  type AdapterAuditReport,
  type ExperimentInput,
  type ExperimentOptions,
  type ExperimentResult,
  type FaultMode,
  type LabErrorCode,
  type LightExperimentResult,
  type PagePoolSnapshot,
} from 'llm-systems-lab';

const input: ExperimentInput = { schemaVersion: 1, seed: 7, tokens: [1, 4, 2], fault: 'none' };
const fault: FaultMode = input.fault;
const code: LabErrorCode = 'INPUT';
const options: ExperimentOptions = { detail: 'light', topK: 1 };
const full: Promise<ExperimentResult> = runExperiment(input);
const light: Promise<LightExperimentResult> = runExperiment(input, { detail: 'light', topK: 1 });
const snapshot: PagePoolSnapshot = new PagePool(16, 1).snapshot();
const error: LabError = new LabError(code, 'typed consumer error');
const model = createModel(7);
const decoder: DecoderAdapter = createDecoderAdapter(model);
const adapted: Promise<AdapterRun> = Promise.resolve(decoder.run(input));
const audit: (adapter: DecoderAdapter) => Promise<AdapterAuditReport> = auditAdapter;
void [fault, options, full, light, snapshot, error, adapted, audit];
`);
  writeFileSync(path.join(consumer, 'tsconfig.json'), `${JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      lib: ['ES2022'],
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      verbatimModuleSyntax: true,
      noEmit: true,
      types: [],
    },
    include: ['index.ts'],
  }, null, 2)}\n`);
  run(process.execPath, [TSC, '-p', path.join(consumer, 'tsconfig.json')], {
    cwd: consumer,
    label: 'external TypeScript consumer',
  });

  const installed = JSON.parse(readFileSync(path.join(consumer, 'node_modules', 'llm-systems-lab', 'package.json'), 'utf8'));
  assert.equal(installed.type, 'module');
  assert.equal(installed.main, './dist/src/index.js');
  assert.equal(installed.types, './dist/src/index.d.ts');
  assert.ok(existsSync(path.join(consumer, 'node_modules', 'llm-systems-lab', 'dist/oracle/reference.json')),
    'the packed package must carry its frozen audit oracle');
  assert.deepEqual(installed.exports['.'], {
    types: './dist/src/index.d.ts',
    import: './dist/src/index.js',
    default: './dist/src/index.js',
  });
});

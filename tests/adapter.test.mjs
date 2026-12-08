import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CachedDecoder,
  MODEL_SPEC,
  auditAdapter,
  createDecoderAdapter,
  createModel,
  fullForward,
  weightsFingerprint,
} from '../dist/src/index.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(ROOT, 'tests/fixtures/reference.json'), 'utf8'));
const cases = fixture.cases.map(({ seed, tokens }) => ({ schemaVersion: 1, seed, tokens, fault: 'none' }));

function localAdapter() {
  const runs = new Map();
  for (const input of cases) {
    const model = createModel(input.seed);
    runs.set(input.seed, createDecoderAdapter(model));
  }
  return { run: (input) => runs.get(input.seed).run(input) };
}

function mappedAdapter(mutate) {
  const adapter = localAdapter();
  return {
    run: async (input) => {
      const result = await adapter.run(input);
      return mutate(structuredClone(result), input);
    },
  };
}

function mechanismAdapter(fault) {
  return {
    async run(input) {
      const model = createModel(input.seed);
      const full = fullForward(model, input.tokens);
      const cached = new CachedDecoder(model, fault);
      const width = MODEL_SPEC.modelDim;
      const vocab = MODEL_SPEC.vocabSize;
      const steps = input.tokens.map((token, position) => {
        const step = cached.step(token);
        return {
          position,
          token,
          fullLogits: Array.from(full.logits.subarray(position * vocab, (position + 1) * vocab)),
          fullHidden: full.hidden.map((layer) => Array.from(layer.subarray(position * width, (position + 1) * width))),
          cachedLogits: Array.from(step.logits),
          cachedHidden: step.hidden.map((layer) => Array.from(layer)),
          cacheEvents: step.cacheEvents,
        };
      });
      return {
        weightsSha256: await weightsFingerprint(model),
        steps,
        cache: cached.snapshot().map((layer) => ({
          length: layer.length,
          keys: Array.from(layer.keys),
          values: Array.from(layer.values),
        })),
      };
    },
  };
}

test('auditAdapter checks the typed full/cached adapter against all 130 frozen cases', async () => {
  const report = await auditAdapter(localAdapter());
  assert.equal(report.ok, true);
  assert.equal(report.firstFailure, null);
  assert.equal(report.cases, 130);
  assert.equal(report.positionsCompared, cases.reduce((sum, input) => sum + input.tokens.length, 0));
  assert.equal(report.oracleSha256, '7f41810d41d84e3e10966bf343350c3de144bd7b4d51db7b9e600e66f5637020');
  assert.deepEqual(report.workSources, ['harness']);
  assert.equal(report.work.totalKvReadSlots, MODEL_SPEC.numLayers * cases.reduce(
    (sum, input) => sum + input.tokens.length * (input.tokens.length + 1) / 2, 0,
  ));
});

test('auditAdapter fails closed when an adapter tries to truncate its oracle input', async () => {
  const adapter = localAdapter();
  let observedFreeze;
  const malicious = {
    async run(input) {
      const result = await adapter.run(input);
      if (input.seed === 1001) {
        observedFreeze = { input: Object.isFrozen(input), tokens: Object.isFrozen(input.tokens) };
        input.tokens.pop();
        result.steps.pop();
        result.cache = result.cache.map((layer) => ({ ...layer, length: 1 }));
      }
      return result;
    },
  };
  await assert.rejects(auditAdapter(malicious), TypeError);
  assert.deepEqual(observedFreeze, { input: true, tokens: true });
});

test('genuine cache-overwrite and positional controls produce distinct artifacts and fail at position 1', async () => {
  const input = cases[1];
  const baseline = JSON.stringify(await createDecoderAdapter(createModel(input.seed)).run(input));
  const artifacts = new Map();
  for (const fault of ['cache-overwrite', 'position-offset']) {
    const artifact = JSON.stringify(await mechanismAdapter(fault).run(input));
    assert.notEqual(artifact, baseline, `${fault} must change decoder state, not only planted output values`);
    artifacts.set(fault, artifact);
    const report = await auditAdapter(mechanismAdapter(fault));
    assert.equal(report.ok, false);
    assert.equal(report.firstFailure.caseIndex, 1);
    assert.equal(report.firstFailure.seed, 1001);
    assert.equal(report.firstFailure.position, 1);
    assert.equal(report.firstFailure.kind, 'cached-logits');
  }
  assert.notEqual(artifacts.get('cache-overwrite'), artifacts.get('position-offset'));
});

test('full-path and final-cache divergences are attributed to the earliest producing position', async () => {
  const full = await auditAdapter(mappedAdapter((result, input) => {
    if (input.seed === 1001) result.steps[1].fullLogits[0] += 0.5;
    return result;
  }));
  assert.equal(full.firstFailure.position, 1);
  assert.equal(full.firstFailure.kind, 'full-logits');
  for (const kind of ['keys', 'values']) {
    const cache = await auditAdapter(mappedAdapter((result, input) => {
      if (input.seed === 1001) result.cache[0][kind][0] += 0.5;
      return result;
    }));
    assert.equal(cache.ok, false);
    assert.equal(cache.firstFailure.position, 0, `${kind} slot 0 must not be attributed to the final token`);
    assert.equal(cache.firstFailure.kind, 'cache');
    assert.equal(cache.firstFailure.layer, 0);
    assert.equal(cache.firstFailure.comparison.firstMismatch, 0);
  }
});

test('work may be explicitly adapter-declared, but never silently omitted', async () => {
  const adapter = localAdapter();
  const declared = {
    run: async (input) => {
      const result = await adapter.run(input);
      delete result.steps[0].cacheEvents;
      result.work = {
        source: 'adapter',
        steps: result.steps.map((step) => ({
          recomputeTokens: 1, kvReadSlots: step.position + 1,
          attentionMacs: 2 * MODEL_SPEC.headDim * MODEL_SPEC.numHeads * (step.position + 1),
        })),
      };
      return result;
    },
  };
  const report = await auditAdapter(declared);
  assert.equal(report.ok, true);
  assert.deepEqual(report.workSources, ['adapter']);
  const missing = mappedAdapter((result) => {
    delete result.steps[0].cacheEvents;
    return result;
  });
  await assert.rejects(auditAdapter(missing), /work/i);
  const mixed = {
    run: async (input) => {
      const result = await adapter.run(input);
      if (input.seed === 1001) {
        delete result.steps[0].cacheEvents;
        result.work = {
          source: 'adapter',
          steps: result.steps.map((step) => ({
            recomputeTokens: 1, kvReadSlots: step.position + 1,
            attentionMacs: 32 * (step.position + 1),
          })),
        };
      }
      return result;
    },
  };
  await assert.rejects(auditAdapter(mixed), /mixed|source/i);
});

test('adapter structural errors and wrong weight fingerprints fail closed', async () => {
  await assert.rejects(auditAdapter(mappedAdapter((result) => {
    result.steps[1].position = 0;
    return result;
  })), /position/);
  await assert.rejects(auditAdapter(mappedAdapter((result) => {
    result.weightsSha256 = '0'.repeat(64);
    return result;
  })), /weight/i);
  await assert.rejects(auditAdapter(mappedAdapter((result, input) => {
    if (input.seed === 1001) result.steps[1].cachedLogits.pop();
    return result;
  })), /length/i);
});

test('CLI audits an offline adapter JSON submission and exits nonzero on divergence', { timeout: 180000 }, async (t) => {
  const temporary = mkdtempSync(path.join(tmpdir(), 'llm-adapter-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const adapter = localAdapter();
  const runs = [];
  for (const input of cases) runs.push(await adapter.run(input));
  const submission = path.join(temporary, 'adapter.json');
  writeFileSync(submission, JSON.stringify({ runs }));
  const command = (file) => spawnSync(process.execPath, [
    path.join(ROOT, 'dist/src/cli.js'), 'audit-adapter', file,
  ], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  const pass = command(submission);
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(JSON.parse(pass.stdout).ok, true);
  const target = runs[1];
  target.steps[1].cachedLogits[0] += 0.5;
  writeFileSync(submission, JSON.stringify({ runs }));
  const fail = command(submission);
  assert.equal(fail.status, 1, fail.stderr);
  assert.equal(JSON.parse(fail.stdout).firstFailure.position, 1);
});

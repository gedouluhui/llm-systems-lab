import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LabError, MODEL_SPEC, validateInput, type ExperimentInput } from '../packages/contracts/index.js';
import { CachedDecoder, fullForward, type CacheEvent, type StepWorkStats } from '../packages/core/decoder.js';
import { compareVectors, TOLERANCES, type VectorComparison } from '../packages/core/experiment.js';
import { weightsFingerprint, type Model } from '../packages/core/model.js';

export type NumericVector = ArrayLike<number>;

/** One independently produced position, retaining both decoder paths. */
export interface AdapterStep {
  position: number;
  token: number;
  fullLogits: NumericVector;
  fullHidden: readonly NumericVector[];
  cachedLogits: NumericVector;
  cachedHidden: readonly NumericVector[];
  /** Optional trace used by the harness to derive work; it is not trusted as measured cost. */
  cacheEvents?: readonly CacheEvent[];
}

export interface AdapterCacheLayer {
  length: number;
  keys: NumericVector;
  values: NumericVector;
}

export interface AdapterDeclaredWork {
  source: 'adapter';
  steps: readonly StepWorkStats[];
}

/** Supply either per-step cache traces or an explicit adapter work declaration. */
export interface AdapterRun {
  weightsSha256: string;
  steps: readonly AdapterStep[];
  cache: readonly AdapterCacheLayer[];
  work?: AdapterDeclaredWork;
}

export interface DecoderAdapter {
  run(input: ExperimentInput): AdapterRun | Promise<AdapterRun>;
}

export type AdapterFailureKind =
  | 'full-logits' | 'full-hidden' | 'cached-logits' | 'cached-hidden' | 'cache';

export interface AdapterAuditFailure {
  caseIndex: number;
  seed: number;
  position: number;
  kind: AdapterFailureKind;
  layer?: number;
  comparison: VectorComparison;
}

export interface AdapterWorkSummary {
  source: 'harness' | 'adapter';
  totalRecomputeTokens: number;
  totalKvReadSlots: number;
  totalAttentionMacs: number;
}

export interface AdapterAuditReport {
  schemaVersion: 1;
  ok: boolean;
  cases: number;
  positionsCompared: number;
  oracleSha256: string;
  tolerances: { atol: number; rtol: number };
  workSources: AdapterWorkSummary['source'][];
  work: AdapterWorkSummary;
  firstFailure: AdapterAuditFailure | null;
}

interface OracleCase {
  seed: number;
  tokens: number[];
  weightsSha256: string;
  logits: number[][];
  hidden: number[][][];
  cache: { keys: number[][]; values: number[][] }[];
}

const ORACLE_URL = new URL('../oracle/reference.json', import.meta.url);
const ORACLE_SHA256 = '7f41810d41d84e3e10966bf343350c3de144bd7b4d51db7b9e600e66f5637020';
const MACS_PER_KV_SLOT = 2 * MODEL_SPEC.headDim * MODEL_SPEC.numHeads;

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LabError('INPUT', `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum) {
    throw new LabError('INPUT', `${label} must be an integer >= ${minimum}`);
  }
  return value;
}

function checkWork(value: unknown): StepWorkStats {
  const work = record(value, 'adapter work');
  return {
    recomputeTokens: integer(work.recomputeTokens, 'recomputeTokens', 1),
    kvReadSlots: integer(work.kvReadSlots, 'kvReadSlots'),
    attentionMacs: integer(work.attentionMacs, 'attentionMacs'),
  };
}

function validateEvents(value: unknown, position: number): CacheEvent[] {
  if (!Array.isArray(value) || value.length !== MODEL_SPEC.numLayers) {
    throw new LabError('INPUT', `cacheEvents at position ${position} must cover every layer`);
  }
  return value.map((entry, layer) => {
    const event = record(entry, 'cache event');
    if (event.layer !== layer || event.writeSlot !== position) {
      throw new LabError('INPUT', `cache event layer/writeSlot is invalid at position ${position}`);
    }
    if (!Array.isArray(event.readSlots)) {
      throw new LabError('INPUT', 'cache event readSlots must be an array');
    }
    const readSlots = event.readSlots.map((slot) => integer(slot, 'cache read slot'));
    if (new Set(readSlots).size !== readSlots.length || readSlots.some((slot) => slot > position)) {
      throw new LabError('INPUT', `cache read slots must be unique and visible at position ${position}`);
    }
    if (event.overwrittenSlot !== null) {
      integer(event.overwrittenSlot, 'overwrittenSlot');
    }
    return { layer, writeSlot: position, readSlots, overwrittenSlot: event.overwrittenSlot as number | null };
  });
}

function loadOracle(): { bytes: Buffer; sha256: string; cases: OracleCase[] } {
  const bytes = readFileSync(ORACLE_URL);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== ORACLE_SHA256) {
    throw new LabError('INPUT', 'frozen audit oracle digest does not match the documented fixture');
  }
  const parsed = record(JSON.parse(bytes.toString('utf8')), 'oracle');
  if (parsed.schemaVersion !== 1 || parsed.modelId !== MODEL_SPEC.id
    || !Array.isArray(parsed.cases) || parsed.cases.length !== 130) {
    throw new LabError('INPUT', 'frozen audit oracle has an invalid schema or case count');
  }
  return { bytes, sha256, cases: parsed.cases as unknown as OracleCase[] };
}

/** Adapt the repository's full and cached decoders without changing their implementation. */
export function createDecoderAdapter(model: Model): DecoderAdapter {
  return {
    async run(input) {
      const checked = validateInput(input);
      if (checked.fault !== 'none') {
        throw new LabError('INPUT', 'decoder adapter audits only the unfaulted decoder');
      }
      const full = fullForward(model, checked.tokens);
      const cached = new CachedDecoder(model);
      const width = MODEL_SPEC.modelDim;
      const vocab = MODEL_SPEC.vocabSize;
      const steps = checked.tokens.map((token, position) => {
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

/**
 * Audit an independently implemented decoder against the checked-in NumPy
 * oracle. Numerical failures are reported, not thrown; malformed submissions
 * fail closed. Work is derived from cache traces or explicitly adapter-declared.
 */
export async function auditAdapter(adapter: DecoderAdapter): Promise<AdapterAuditReport> {
  if (typeof adapter?.run !== 'function') {
    throw new LabError('INPUT', 'decoder adapter must provide run(input)');
  }
  const oracle = loadOracle();
  const workSources = new Set<AdapterWorkSummary['source']>();
  const work: AdapterWorkSummary = {
    source: 'harness', totalRecomputeTokens: 0, totalKvReadSlots: 0, totalAttentionMacs: 0,
  };
  let positionsCompared = 0;
  let firstFailure: AdapterAuditFailure | null = null;

  for (let caseIndex = 0; caseIndex < oracle.cases.length; caseIndex += 1) {
    const expected = oracle.cases[caseIndex]!;
    const expectedTokens = [...expected.tokens];
    const input: ExperimentInput = {
      schemaVersion: 1, seed: expected.seed, tokens: [...expectedTokens], fault: 'none',
    };
    Object.freeze(input.tokens);
    Object.freeze(input);
    const raw = record(await adapter.run(input), 'adapter run');
    if (input.tokens.length !== expectedTokens.length
      || input.tokens.some((token, index) => token !== expectedTokens[index])
      || expected.tokens.length !== expectedTokens.length
      || expected.tokens.some((token, index) => token !== expectedTokens[index])) {
      throw new LabError('INPUT', `adapter mutated the frozen oracle input for seed ${expected.seed}`);
    }
    if (raw.weightsSha256 !== expected.weightsSha256) {
      throw new LabError('INPUT', `adapter weight fingerprint mismatch for seed ${expected.seed}`);
    }
    if (!Array.isArray(raw.steps) || raw.steps.length !== expected.tokens.length) {
      throw new LabError('INPUT', `adapter step count mismatch for seed ${expected.seed}`);
    }
    const hasTraces = raw.steps.every((step) => record(step, 'adapter step').cacheEvents !== undefined);
    const hasDeclared = raw.work !== undefined;
    if (hasTraces === hasDeclared) {
      throw new LabError('INPUT', 'adapter work requires either cache traces or an explicit source: adapter declaration');
    }
    let declared: readonly StepWorkStats[] = [];
    let source: AdapterWorkSummary['source'] = 'harness';
    if (hasDeclared) {
      const declaration = record(raw.work, 'adapter work declaration');
      if (declaration.source !== 'adapter' || !Array.isArray(declaration.steps)
        || declaration.steps.length !== raw.steps.length) {
        throw new LabError('INPUT', 'adapter work declaration requires source: adapter and one entry per step');
      }
      declared = declaration.steps.map(checkWork);
      source = 'adapter';
    }
    if (workSources.size > 0 && !workSources.has(source)) {
      throw new LabError('INPUT', 'adapter work source must be consistent; mixed harness/adapter accounting is not allowed');
    }
    workSources.add(source);

    for (let position = 0; position < expected.tokens.length; position += 1) {
      const step = record(raw.steps[position], 'adapter step');
      if (step.position !== position || step.token !== expected.tokens[position]) {
        throw new LabError('INPUT', `adapter position/token mismatch for seed ${expected.seed} at position ${position}`);
      }
      const vectors: { kind: AdapterFailureKind; actual: unknown; reference: unknown; layer?: number }[] = [
        { kind: 'full-logits', actual: step.fullLogits, reference: expected.logits[position] },
        { kind: 'cached-logits', actual: step.cachedLogits, reference: expected.logits[position] },
      ];
      for (const path of ['full', 'cached'] as const) {
        const hidden = step[`${path}Hidden`];
        if (!Array.isArray(hidden) || hidden.length !== MODEL_SPEC.numLayers) {
          throw new LabError('INPUT', `${path}Hidden must cover every layer at position ${position}`);
        }
        for (let layer = 0; layer < hidden.length; layer += 1) {
          vectors.push({
            kind: `${path}-hidden`, layer, actual: hidden[layer],
            reference: expected.hidden[layer]?.[position],
          });
        }
      }
      for (const vector of vectors) {
        const comparison = compareVectors(vector.actual, vector.reference);
        if (!comparison.passes && firstFailure === null) {
          firstFailure = {
            caseIndex, seed: expected.seed, position, kind: vector.kind,
            ...(vector.layer === undefined ? {} : { layer: vector.layer }), comparison,
          };
        }
      }
      const stepWork = hasTraces
        ? deriveWork(validateEvents(step.cacheEvents, position))
        : declared[position]!;
      work.totalRecomputeTokens += stepWork.recomputeTokens;
      work.totalKvReadSlots += stepWork.kvReadSlots;
      work.totalAttentionMacs += stepWork.attentionMacs;
      positionsCompared += 1;
    }

    if (!Array.isArray(raw.cache) || raw.cache.length !== MODEL_SPEC.numLayers) {
      throw new LabError('INPUT', `adapter cache must cover every layer for seed ${expected.seed}`);
    }
    for (let layer = 0; layer < raw.cache.length; layer += 1) {
      const cache = record(raw.cache[layer], 'adapter cache layer');
      if (cache.length !== expected.tokens.length) {
        throw new LabError('INPUT', `adapter cache length mismatch for seed ${expected.seed}`);
      }
      for (const kind of ['keys', 'values'] as const) {
        const comparison = compareVectors(cache[kind], expected.cache[layer]?.[kind]?.flat());
        if (!comparison.passes && firstFailure === null) {
          if (comparison.firstMismatch === null) {
            throw new LabError('INPUT', `adapter cache mismatch has no attributable position for seed ${expected.seed}`);
          }
          firstFailure = {
            caseIndex, seed: expected.seed,
            position: Math.floor(comparison.firstMismatch / MODEL_SPEC.modelDim),
            kind: 'cache', layer, comparison,
          };
        }
      }
    }
  }

  return {
    schemaVersion: 1,
    ok: firstFailure === null,
    cases: oracle.cases.length,
    positionsCompared,
    oracleSha256: oracle.sha256,
    tolerances: { ...TOLERANCES },
    workSources: [...workSources],
    work: { ...work, source: workSources.size === 1 ? [...workSources][0]! : 'harness' },
    firstFailure,
  };
}

function deriveWork(events: readonly CacheEvent[]): StepWorkStats {
  const kvReadSlots = events.reduce((sum, event) => sum + event.readSlots.length, 0);
  return { recomputeTokens: 1, kvReadSlots, attentionMacs: MACS_PER_KV_SLOT * kvReadSlots };
}

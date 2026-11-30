# Changelog

## 0.1.0-a2 — 2026-11-30

- Publish a typed ESM package root with bundled declarations and an offline packed-consumer contract.
- Record allowed macOS native-spawn skips explicitly in verification evidence instead of misclassifying them as failed TypeScript tests.

## Unreleased

- Add typed `DecoderAdapter` / `createDecoderAdapter()` and public `auditAdapter()` for independent full/cached decoder implementations, with per-call frozen oracle inputs, post-call integrity/cardinality checks, earliest K/V-slot failure attribution, and harness-derived or explicitly adapter-declared work accounting.
- Add offline `audit-adapter FILE` CLI support and an independent Python/PyTorch example covering all 130 NumPy oracle cases, with distinct cache-write and positional-embedding negative controls that fail at position 1.
- Ship the frozen oracle inside packed artifacts and trigger full read-only CI on `v*` tags.

## 0.1.0-a1 — 2026-11-28

- Align public governance, bilingual quickstarts, issue templates, and documentation validation.
- Derive package version and public verification counts from authoritative metadata and evidence receipts.
- Make documentation contract tests self-contained and pin all external CI/Pages Actions to immutable commits.
- Current source version. Publication status and supported environments are documented in [README.md](README.md).

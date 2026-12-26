import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReview } from '../src/semantics/trajectory/reviews.ts';
import { overviewSql } from '../src/semantics/trajectory/overview.ts';
import { runtimeSql, telemetrySql, timelineSql } from '../src/semantics/trajectory/runtime.ts';
import { contextLossSql } from '../src/semantics/trajectory/session.ts';

const draft = { sourceVersion: 'a'.repeat(32), previous: null, evidence: { session: 'agent:1', seq: 2 }, outcome: 'success',
  reason: ' Test run verified. ', taskKey: ' report ', lesson: ' Check totals ', training: false };
const from = '2026-11-17T00:00:00Z';
const to = '2026-11-18T00:00:00Z';

test('a decision or a reusable lesson needs evidence, uncertainty alone can be recorded', () => {
  assert.deepEqual(parseReview(draft), { ...draft, reason: 'Test run verified.', taskKey: 'report', lesson: 'Check totals' });
  assert.throws(() => parseReview({ ...draft, evidence: null }), /step/);
  assert.throws(() => parseReview({ ...draft, outcome: 'unknown', evidence: null }), /lesson/);
  const unclear = parseReview({ ...draft, outcome: 'unknown', evidence: null, lesson: '' });
  assert.equal(unclear.training, false);
  assert.equal(unclear.evidence, null);
  for (const outcome of ['failed', 'unknown']) {
    assert.throws(() => parseReview({ ...draft, outcome, training: true }), /successful/);
  }
});

test('check all fields before building a review statement', () => {
  for (const change of [{ evidence: { ...draft.evidence, seq: 0 } }, { evidence: { ...draft.evidence, seq: 1.5 } },
    { evidence: { session: 'no/slashes', seq: 1 } }, { reason: ' ' }, { lesson: 'x'.repeat(2001) }, { taskKey: 'x'.repeat(65) },
    { taskKey: 'abc\0' }, { training: 'yes' }, { sourceVersion: 'bad' }, { previous: 'bad' }, { previous: '-'.repeat(36) }, { outcome: 'approved' }]) {
    assert.throws(() => parseReview({ ...draft, ...change }));
  }
});

test('validate filters, per-turn navigation and runtime queries before execution', () => {
  assert.throws(() => overviewSql('d', from, to, 'constructor', 0), /filter/);
  assert.throws(() => overviewSql('d', from, to, 'lessons', 0, 'x'.repeat(201)), /200/);
  assert.throws(() => overviewSql('d', from, to, 'all', -1), /offset/);
  assert.throws(() => runtimeSql('d', from, to, 'other'), /ranking/);
  assert.throws(() => runtimeSql('d', to, from, 'model'), /range/);
  assert.throws(() => timelineSql('d', 's', 0, 0, -2), /event/);
  assert.throws(() => timelineSql('d', 's', 0, 0.5), /offset/);
});

test('cohort filters, prefix-cache ranking, context-loss search and OTel telemetry correlation validate and compile cleanly', () => {
  const ov = overviewSql('otel', from, to, 'suspect', 0, 'refund', { model: 'claude-sonnet-5-5', version: '2.1.322', prompt: 'a1b2c3d4' });
  assert.equal(ov.length, 3);
  assert.equal(ov[2]!.title, 'Version and prompt cohorts');
  assert.match(ov[0]!.sql, /all_cohort\.model = 'claude-sonnet-5-5'/);
  assert.match(ov[0]!.sql, /auto_triage/);

  const learn = overviewSql('otel', from, to, 'lessons', 0, '');
  assert.equal(learn.length, 5);
  assert.equal(learn[4]!.title, 'Active agent memories');

  const rt = runtimeSql('otel', from, to, 'cache', { model: 'demo-assistant' });
  assert.equal(rt.length, 4);
  assert.match(rt[0]!.sql, /cache_hit_pct/);
  assert.match(rt[0]!.sql, /cost_usd/);
  assert.equal(rt[3]!.title, 'Tool reliability and latency breakdown');

  const loss = contextLossSql('otel', 'catalog', 'X-Idempotency-Key');
  assert.match(loss.dropped.sql, /X-Idempotency-Key/);
  assert.match(loss.repeats.sql, /repeat_visible = FALSE/);
  assert.throws(() => contextLossSql('otel', 'catalog', 'x'.repeat(201)), /200/);

  const tel = telemetrySql('otel', ['7f4a9c12e8b34d56a01928374655abcd']);
  assert.match(tel.spans.sql, /FROM otel\.otel_traces/);
  assert.match(tel.logs.sql, /FROM otel\.otel_logs/);
  assert.throws(() => telemetrySql('otel', ['not-hex!']), /hex trace IDs/);
});

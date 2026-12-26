import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callUrl, evidenceKey, overviewUrl, parseOverview, runtimeBins, taskName } from '../src/lib/agents/overview.ts';
import { elapsed } from '../src/lib/agents/format.ts';

test('the queue round trips filters and selections, with search scoped to lessons', () => {
  const state = { ...parseOverview(''), range: { from: 100, to: 999 }, view: 'lessons' as const, offset: 20,
    q: 'invoices & refunds', selected: 'agent:12' };
  const url = new URL(overviewUrl(state), 'http://localhost');
  assert.deepEqual(parseOverview(url.search), state);
  assert.equal(overviewUrl({ ...state, view: 'runtime', sort: 'errors' }), '/agents/overview?from=100&to=999&view=runtime&sort=errors');
  assert.equal(overviewUrl(parseOverview('?view=unrecognized&q=else&offset=-1')), '/agents/overview');
  assert.equal(overviewUrl(parseOverview('?view=training&q=ignored')), '/agents/overview?view=training');
  assert.equal(parseOverview('?offset=8.5').offset, 0);
  assert.equal(taskName({ title: '', first_input: '<tag>\n Fix the report' }), 'Fix the report');
  const withCohort = parseOverview('?view=suspect&q=catalog&model=demo-assistant&version=2.1.320&prompt=a1b2');
  assert.equal(overviewUrl(withCohort), '/agents/overview?view=suspect&model=demo-assistant&version=2.1.320&prompt=a1b2&q=catalog');
});

test('a tool deep link opens its requesting step on the right branch, even when its parent is on another page', () => {
  const tool = { root_id: 'main', session_id: 'worker:2', parent_seq: '207', seq: '210', kind: 'tool_call' };
  assert.equal(callUrl(tool), '/agents/sessions/main?sel=s%3Aworker%3A2%3A207&view=timeline&event=210');
  assert.equal(callUrl({ ...tool, kind: 'llm_call', parent_seq: null }), '/agents/sessions/main?sel=s%3Aworker%3A2%3A210&view=timeline');
  assert.equal(evidenceKey({ evidence_session_id: 'worker:2', evidence_seq: '207' }), 's:worker:2:207');
  assert.equal(evidenceKey({ evidence_session_id: null, evidence_seq: null }), null);
});

test('runtime zoom ranges are adjacent, including empty buckets and the last fractional interval', () => {
  const bins = runtimeBins(1000, 1010, 3, [{ bucket: '0', tools: '2' }, { bucket: 2, tools: 1 }]);
  assert.deepEqual(bins.map((b) => [b.from, b.to, b.row?.tools]), [[1000, 1004, '2'], [1004, 1008, undefined], [1008, 1010, 1]]);
  assert.deepEqual(runtimeBins(0, 1, 24, []).map((b) => b.to - b.from).filter(Boolean), [1]);
  assert.deepEqual([null, undefined, 0, '65000', 1200000].map(elapsed), ['—', '—', '0ms', '65ms', '1.2s']);
});

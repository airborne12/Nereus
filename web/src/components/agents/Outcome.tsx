import { text } from '../../lib/agents/format.ts';

const labels = { unreviewed: 'Unreviewed', outdated: 'Outdated', unknown: 'Unclear', success: 'Successful', failed: 'Failed' };

export function Outcome({ value }: { value: unknown }) {
  const key = Object.hasOwn(labels, text(value)) ? text(value) as keyof typeof labels : 'unreviewed';
  return <span className={`ag-outcome is-${key}`}>{labels[key]}</span>;
}

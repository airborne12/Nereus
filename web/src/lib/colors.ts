const LEVELS: [RegExp, string][] = [
  [/^(trace|debug)$/i, 'var(--color-border-strong)'],
  [/^info(rmation)?$/i, 'var(--color-info)'],
  [/^warn(ing)?$/i, 'var(--color-warning-mark)'],
  [/^(error|fatal|critical)$/i, 'var(--color-danger)'],
];

/** The colour of a data series: a log level keeps its own colour everywhere, others take the palette in order. */
export function seriesColor(name: string, i: number): string {
  return LEVELS.find(([re]) => re.test(name))?.[1] ?? `var(--color-series-${(i % 8) + 1})`;
}

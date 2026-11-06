const integer = new Intl.NumberFormat('en-US');

/** Token counts in K units (1K = 1024 tokens) so a 262144-token window reads
 *  as "256K" instead of "262,144". One decimal below 100K keeps the growing
 *  used-token side readable; above that the decimal is noise in a status bar. */
export function tokensK(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0K';
  const k = value / 1024;
  if (k < 0.1) return '<0.1K';
  const text = k < 100 ? k.toFixed(1).replace(/\.0$/, '') : integer.format(Math.round(k));
  return `${text}K`;
}

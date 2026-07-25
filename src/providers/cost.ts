// @ts-nocheck
export function computeCostJpy(model: string, usage: any, pricing: any, fxRateToJpy: number): any {
  const p = pricing?.[model];
  if (!p) return { cost_usd: 0, cost_jpy: 0, breakdown: null, priced: false };
  const inUsd = ((usage.input_tokens ?? 0) / 1_000_000) * (p.input_usd_per_mtok ?? 0);
  const outUsd = ((usage.output_tokens ?? 0) / 1_000_000) * (p.output_usd_per_mtok ?? 0);
  const cacheUsd = ((usage.cache_read_tokens ?? 0) / 1_000_000) * (p.cache_read_usd_per_mtok ?? 0);
  const cost_usd = inUsd + outUsd + cacheUsd;
  return { cost_usd, cost_jpy: cost_usd * fxRateToJpy, breakdown: { inUsd, outUsd, cacheUsd }, priced: true };
}

// Gasto E entrega (impressões, cliques, cliques no link, visualizações da página, inícios de checkout) no DIA DO WORKSPACE.
// A Meta entrega o diário por dia da CONTA (EUA): no "hoje" de São Paulo só aparecia o pedaço datado de hoje lá, e o resto
// ficava em "ontem". Aqui os totais por conjunto vêm das HORAS (já convertidas para o fuso do workspace) e são repartidos
// entre os anúncios do conjunto na proporção do que cada um fez no diário (a Meta não entrega hora por anúncio):
//   conjunto/campanha/conta/total = exatos (soma das horas); anúncio = proporcional (melhor estimativa possível).
// Função pura (testável). Alcance, cliques de saída e compras da Meta não existem por hora e seguem o diário.
import type { SpendRow } from "./report";

export type HourlyAdsetRow = {
  account_id: string;
  campaign_id: string;
  campaign_name: string | null;
  adset_id: string;
  currency: string | null;
  spend: number | string | null;
  spend_native: number | string | null;
  impressions: number | string | null;
  clicks: number | string | null;
  link_clicks: number | string | null;
  landing_page_views: number | string | null;
  initiate_checkouts: number | string | null;
};

const METRICS = ["spend", "impressions", "clicks", "link_clicks", "landing_page_views", "initiate_checkouts"] as const;
type Metric = (typeof METRICS)[number];

const N = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const adsetKey = (r: { account_id: string; campaign_id: string; adset_id: string }) => `${r.account_id}|${r.campaign_id}|${r.adset_id}`;

/** Divide `total` (em unidades de `unit`) pelos pesos, somando exatamente o total (maiores restos). */
export function distribute(total: number, weights: number[], unit: number): number[] {
  const whole = Math.round(total * unit);
  if (!weights.length) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  const w = sum > 0 ? weights : weights.map(() => 1);
  const wSum = sum > 0 ? sum : weights.length;
  const raw = w.map((x) => (whole * x) / wSum);
  const out = raw.map(Math.floor);
  let left = whole - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k].i] += 1;
  return out.map((v) => v / unit);
}

const unitOf = (m: Metric) => (m === "spend" ? 100 : 1);

const zeroed = (r: SpendRow): SpendRow => ({ ...r, impressions: 0, reach: 0, clicks: 0, link_clicks: 0, outbound_clicks: 0, spend: 0, meta_purchases: 0, landing_page_views: 0, initiate_checkouts: 0 });

/**
 * @param rows       linhas diárias (por anúncio) já no escopo (oferta/conta/campanha/conjunto), do período.
 * @param hourly     somas por conjunto das horas do período, no MESMO escopo.
 * @param templates  linhas diárias da janela do período ± 1 dia (dia da conta ≠ dia do workspace nas pontas). Servem para
 *                   (1) repartir o total do conjunto entre os anúncios pelo que cada um fez em volta do período e
 *                   (2) dar identidade (anúncio/nomes) a conjuntos que entregaram no período mas não têm linha diária nele
 *                   (ex.: a noite de ontem na conta = hoje em São Paulo). Sem modelos, os pesos vêm das próprias linhas.
 */
export function alignDeliveryToWorkspaceDay(rows: SpendRow[], hourly: HourlyAdsetRow[], templates: SpendRow[] = []): SpendRow[] {
  const target = new Map<string, HourlyAdsetRow>();
  for (const h of hourly) target.set(adsetKey(h), h);
  const own = new Map<string, SpendRow[]>();
  for (const r of rows) own.set(adsetKey(r), [...(own.get(adsetKey(r)) ?? []), r]);
  // Soma dos modelos por anúncio (peso e identidade).
  const near = new Map<string, Map<string, SpendRow>>();
  for (const t of templates) {
    const key = adsetKey(t);
    const byAd = near.get(key) ?? new Map<string, SpendRow>();
    const acc = (byAd.get(t.ad_id) ?? zeroed(t)) as Record<string, unknown>;
    for (const m of METRICS) acc[m] = N(acc[m]) + N(t[m as keyof SpendRow]);
    byAd.set(t.ad_id, acc as SpendRow);
    near.set(key, byAd);
  }

  const spread = (ads: SpendRow[], weightRows: SpendRow[], h: HourlyAdsetRow | undefined): SpendRow[] => {
    const keep = !!h;
    const results = ads.map((r) => ({ ...r, reach: keep ? r.reach : 0, outbound_clicks: keep ? r.outbound_clicks : 0, meta_purchases: keep ? r.meta_purchases : 0 }) as SpendRow);
    for (const m of METRICS) {
      let weights = weightRows.map((r) => N(r[m as keyof SpendRow]));
      if (weights.every((x) => x === 0)) weights = weightRows.map((r) => N(r.spend));
      const parts = distribute(h ? N(h[m]) : 0, weights, unitOf(m));
      results.forEach((r, i) => { (r as Record<string, unknown>)[m] = parts[i]; });
    }
    return results;
  };

  const replaced = new Map<SpendRow, SpendRow>();
  const extra: SpendRow[] = [];
  const keys = new Set([...own.keys(), ...[...target].filter(([, h]) => METRICS.some((m) => N(h[m]) > 0)).map(([k]) => k)]);
  for (const key of keys) {
    const h = target.get(key);
    const mine = own.get(key) ?? [];
    const neighbors = near.get(key);
    // Anúncios do conjunto: os das linhas do período + os vizinhos (sem repetir). Pesos: vizinhança (se houver) ou as próprias linhas.
    const ads: SpendRow[] = [...mine];
    if (h && neighbors) for (const [adId, t] of neighbors) if (!ads.some((a) => a.ad_id === adId)) ads.push(zeroed(t));
    if (!ads.length) {
      ads.push(zeroed({
        account_id: h!.account_id, campaign_id: h!.campaign_id, campaign_name: h!.campaign_name, adset_id: h!.adset_id, adset_name: null,
        ad_id: h!.adset_id, ad_name: "(anúncios do conjunto)", currency: h!.currency, impressions: 0, clicks: 0, outbound_clicks: 0, spend: 0, meta_purchases: 0,
      }));
    }
    const weightRows = ads.map((a) => (h && neighbors ? neighbors.get(a.ad_id) : undefined) ?? (mine.find((m) => m.ad_id === a.ad_id) ?? a));
    const out = spread(ads, weightRows, h);
    ads.forEach((a, i) => { if (mine.includes(a)) replaced.set(a, out[i]); else if (METRICS.some((m) => N(out[i][m as keyof SpendRow]) > 0)) extra.push(out[i]); });
  }
  return [...rows.map((r) => replaced.get(r)!), ...extra];
}

/** Gasto em dólar (moeda nativa da conta) das horas: base do "US$" ao lado do valor em reais. */
export function hourlyUsdSpend(hourly: HourlyAdsetRow[]): number {
  return Math.round(hourly.filter((h) => h.currency === "USD").reduce((a, h) => a + N(h.spend_native), 0) * 100) / 100;
}

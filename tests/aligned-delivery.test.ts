import { describe, expect, it } from "vitest";
import { alignDeliveryToWorkspaceDay, distribute, hourlyUsdSpend, type HourlyAdsetRow } from "@/lib/core/aligned-delivery";
import { totals, type SpendRow } from "@/lib/core/report";

const ad = (adId: string, adsetId: string, over: Partial<SpendRow> = {}): SpendRow => ({
  account_id: "A", campaign_id: "C", campaign_name: "Camp", adset_id: adsetId, adset_name: "Conj", ad_id: adId, ad_name: adId, currency: "BRL",
  impressions: 0, reach: 0, clicks: 0, link_clicks: 0, outbound_clicks: 0, spend: 0, meta_purchases: 0, landing_page_views: 0, initiate_checkouts: 0, ...over,
});
const hour = (adsetId: string, over: Partial<HourlyAdsetRow> = {}): HourlyAdsetRow => ({
  account_id: "A", campaign_id: "C", campaign_name: "Camp", adset_id: adsetId, currency: "USD", spend: 0, spend_native: 0,
  impressions: 0, clicks: 0, link_clicks: 0, landing_page_views: 0, initiate_checkouts: 0, ...over,
});

describe("distribute", () => {
  it("soma exatamente o total (maiores restos)", () => {
    expect(distribute(10, [1, 1, 1], 1).reduce((a, b) => a + b, 0)).toBe(10);
    expect(distribute(0.07, [1, 1, 1], 100).reduce((a, b) => a + b, 0)).toBeCloseTo(0.07, 10);
  });
  it("pesos zerados dividem por igual", () => {
    expect(distribute(4, [0, 0], 1)).toEqual([2, 2]);
  });
});

describe("alignDeliveryToWorkspaceDay", () => {
  it("troca gasto e entrega do conjunto pelo total das horas, repartido pelos anúncios", () => {
    const rows = [
      ad("a1", "S1", { impressions: 30, link_clicks: 1, clicks: 1, spend: 1, landing_page_views: 1 }),
      ad("a2", "S1", { impressions: 10, link_clicks: 3, clicks: 3, spend: 3, landing_page_views: 3 }),
    ];
    const out = alignDeliveryToWorkspaceDay(rows, [hour("S1", { spend: 21.61, impressions: 160, clicks: 27, link_clicks: 23, landing_page_views: 19, initiate_checkouts: 2 })]);
    const t = totals(out, []);
    expect(t.spend).toBe(21.61);
    expect(t.impressions).toBe(160);
    expect(t.clicks).toBe(23); // cliques = cliques no link
    expect(t.landing_page_views).toBe(19);
    expect(t.initiate_checkouts).toBe(2);
    expect(out[0].impressions).toBe(120); // 30/40 do diário
  });

  it("conjunto sem hora no período zera; linhas sem peso dividem por igual", () => {
    const out = alignDeliveryToWorkspaceDay([ad("a1", "S9", { impressions: 50, spend: 2, meta_purchases: 1 })], []);
    expect(out[0]).toMatchObject({ impressions: 0, spend: 0, link_clicks: 0, landing_page_views: 0, meta_purchases: 0 });
  });

  it("conjunto só nas horas (noite de ontem na conta = hoje aqui) ganha linhas com a identidade dos dias vizinhos", () => {
    const tpl = [ad("x1", "S2", { spend: 3, ad_name: "Anúncio X" }), ad("x2", "S2", { spend: 1, ad_name: "Anúncio Y" })];
    const out = alignDeliveryToWorkspaceDay([], [hour("S2", { spend: 4, impressions: 100, link_clicks: 8 })], tpl);
    expect(out.map((r) => r.ad_name)).toEqual(["Anúncio X", "Anúncio Y"]);
    expect(totals(out, [])).toMatchObject({ spend: 4, impressions: 100, clicks: 8 });
    expect(out[0].impressions).toBe(75);
  });

  it("sem modelo vizinho cria uma linha do conjunto; hora sem entrega não cria linha", () => {
    const out = alignDeliveryToWorkspaceDay([], [hour("S3", { spend: 1, impressions: 5 }), hour("S4")]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ adset_id: "S3", impressions: 5, spend: 1 });
  });

  it("anúncios vizinhos (dias em volta) dão os pesos quando só um anúncio tem linha no período", () => {
    const rows = [ad("a1", "S1", { impressions: 32, spend: 1 })];
    const tpl = [ad("a1", "S1", { impressions: 32, spend: 1 }), ad("a2", "S1", { impressions: 96, spend: 3 })];
    const out = alignDeliveryToWorkspaceDay(rows, [hour("S1", { spend: 4, impressions: 160 })], tpl);
    expect(out.map((r) => [r.ad_id, r.impressions])).toEqual([["a1", 40], ["a2", 120]]);
    expect(totals(out, [])).toMatchObject({ spend: 4, impressions: 160 });
  });

  it("USD vem do gasto nativo das horas", () => {
    expect(hourlyUsdSpend([hour("S1", { spend_native: 3.9 }), hour("S2", { currency: "BRL", spend_native: 50 })])).toBe(3.9);
  });
});

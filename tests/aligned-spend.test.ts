import { describe, expect, it } from "vitest";
import { alignRowsToWorkspaceDay } from "@/lib/core/aligned-spend";
import { derive, emptySums } from "@/lib/core/metrics";
import type { MetaTableRow } from "@/lib/core/meta-metrics";

const row = (level: MetaTableRow["level"], id: string, spend: number, sales = 0, children: MetaTableRow[] = []): MetaTableRow => ({
  id, level, name: id, accountId: "A1", campaignId: null, adsetId: null, status: null, lastSync: null, budget: null, bidCap: null,
  reach: null, frequency: null, video: null, metrics: derive({ ...emptySums(), spend, approved_count: sales, gross_revenue: sales * 20 }),
  drillUrl: null, managerUrl: null, children,
});

describe("alignRowsToWorkspaceDay", () => {
  const entries = [
    { accountId: "A1", campaignId: "C1", adsetId: "S1", spend: 1.6 },
    { accountId: "A1", campaignId: "C2", adsetId: "S2", spend: 2.26 },
  ];

  it("troca o gasto de campanha pelo das horas e recalcula CPA", () => {
    const [c1, c2] = alignRowsToWorkspaceDay([row("campaign", "C1", 0, 1), row("campaign", "C2", 0.6)], entries);
    expect(c1.metrics.spend).toBe(1.6);
    expect(c1.metrics.cpa).toBe(1.6);
    expect(c2.metrics.spend).toBe(2.26);
  });

  it("conta soma tudo; linha sem horas fica zerada; anúncio não muda", () => {
    const [acc, other, ad] = alignRowsToWorkspaceDay([row("account", "A1", 0.6), row("campaign", "C9", 5), row("ad", "X", 0.6)], entries);
    expect(acc.metrics.spend).toBe(3.86);
    expect(other.metrics.spend).toBe(0);
    expect(ad.metrics.spend).toBe(0.6);
  });

  it("filhos (conjuntos) também são ajustados", () => {
    const [c] = alignRowsToWorkspaceDay([row("campaign", "C1", 0, 0, [row("adset", "S1", 0)])], entries);
    expect(c.children[0].metrics.spend).toBe(1.6);
  });
});

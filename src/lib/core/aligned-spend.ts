import { derive } from "./metrics";
import type { MetaTableRow } from "./meta-metrics";

/** Gasto por conjunto no dia do WORKSPACE (soma das horas). Chave: conta|campanha|conjunto. */
export type AdsetSpendEntry = { accountId: string; campaignId: string; adsetId: string; spend: number };

export const adsetSpendKey = (accountId: string, campaignId: string, adsetId: string) => `${accountId}|${campaignId}|${adsetId}`;

/**
 * Troca o gasto das linhas de conta/campanha/conjunto pelo gasto no fuso do workspace (mesmo critério dos cartões do Resumo)
 * e recalcula CPA, ROAS, lucro etc. Anúncios não têm gasto por hora: ficam como estão (gasto diário da conta).
 */
export function alignRowsToWorkspaceDay(rows: MetaTableRow[], entries: AdsetSpendEntry[]): MetaTableRow[] {
  const byAccount = new Map<string, number>();
  const byCampaign = new Map<string, number>();
  const byAdset = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, value: number) => map.set(key, (map.get(key) ?? 0) + value);
  for (const e of entries) {
    add(byAccount, e.accountId, e.spend);
    add(byCampaign, e.campaignId, e.spend);
    add(byAdset, e.adsetId, e.spend);
  }
  const round = (value: number | undefined) => Math.round((value ?? 0) * 100) / 100;
  const apply = (row: MetaTableRow): MetaTableRow => {
    const spend = row.level === "account" ? byAccount.get(row.id)
      : row.level === "campaign" ? byCampaign.get(row.id)
        : row.level === "adset" ? byAdset.get(row.id)
          : null;
    const metrics = row.level === "ad" || row.id.startsWith("__") ? row.metrics : derive({ ...row.metrics, spend: round(spend ?? undefined) });
    return { ...row, metrics, children: row.children.map(apply) };
  };
  return rows.map(apply);
}

import "server-only";
import type { Db } from "./supabase/types";
import { addDays, dayRangeUtc, resolveRange, todayIn } from "./core/dates";
import { spendStatus } from "./core/spend-status";
import { attachPixelEvents, buildTree, pixelFunnelOf, totals, type OrderRow, type PixelEventRow, type SpendRow } from "./core/report";
import { scopeOfferSpendRows, scopeOfferSpendRowsByBindings, type OfferMetaBinding, type OfferSpendLink, type ScopeKeys } from "./core/offer-spend-scope";
import { mergeBindings } from "./core/offer-pixel-scope";
import { loadPixelDerivation } from "./services/offer-auto-link";
import type { Workspace } from "./session";
import type { AdsetConfig, CampaignConfig, ReachLevel, VideoRow } from "./core/meta-advanced";
import { buildSummaryAnalytics, isMetaSession, type HourlyInput, type SummaryAttribution, type SummaryOrder, type SummarySession } from "./core/summary";
import { timed } from "./perf";
import { convertOrders, type FxRate } from "./core/order-fx";
import type { AdsetSpendEntry } from "./core/aligned-spend";
import { alignDeliveryToWorkspaceDay, hourlyUsdSpend, type HourlyAdsetRow } from "./core/aligned-delivery";

// Consultas da interface. Toda métrica passa por core/metrics.ts (via report.ts).

export type Filters = {
  from: string;
  to: string;
  preset: string;
  offer: string | null;
  account: string | null;
  source: string | null;
  campaign: string | null;
  adset: string | null;
  ad: string | null;
  status: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[0-9]{1,30}$/;
const STATUSES = ["pending", "refused", "canceled", "paid", "refund_requested", "disputed", "refunded", "chargedback"];

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export function parseFilters(sp: SP, tz: string, fixedOffer?: string): Filters {
  const range = resolveRange({ preset: one(sp.preset), from: one(sp.from), to: one(sp.to) }, tz);
  const offer = fixedOffer ?? one(sp.offer);
  const src = one(sp.source).trim();
  return {
    ...range,
    offer: UUID.test(offer) ? offer : null,
    account: ID.test(one(sp.account)) ? one(sp.account) : null,
    source: src && src.length <= 60 ? src : null,
    campaign: ID.test(one(sp.campaign)) ? one(sp.campaign) : null,
    adset: ID.test(one(sp.adset)) ? one(sp.adset) : null,
    ad: ID.test(one(sp.ad)) ? one(sp.ad) : null,
    status: STATUSES.includes(one(sp.status)) ? one(sp.status) : null,
  };
}

export async function loadReport(sb: Db, ws: Workspace, f: Filters, options: { includeTree?: boolean } = {}) {
  return timed("report.load", { offerScoped: !!f.offer, includeTree: options.includeTree !== false }, async () => {
  const offers = f.offer ? [f.offer] : null;
  const [spend, orders, offerLinks, workspaceOfferLinks, bindingResult, excluded, pixelScope, pixelEvents, spendNative] = await Promise.all([
    timed("report.spend", { offerScoped: !!f.offer }, () => sb.rpc("report_spend_rows", {
      // O escopo de oferta é aplicado abaixo por IDs persistentes. Conta sem
      // filtro só é aceita quando pertence exclusivamente a uma oferta.
      p_workspace: ws.id, p_offer_ids: null, p_from: f.from, p_to: f.to, p_currency: ws.currency,
      p_account_id: f.account, p_campaign_id: f.campaign, p_adset_id: f.adset, p_ad_id: f.ad,
    })),
    timed("report.orders", { offerScoped: !!f.offer }, () => sb.rpc("report_order_rows", {
      p_workspace: ws.id, p_offer_ids: offers, p_from: f.from, p_to: f.to, p_tz: ws.timezone, p_currency: ws.currency,
      p_source: f.source, p_campaign_id: f.campaign, p_adset_id: f.adset, p_ad_id: f.ad, p_status: f.status, p_account_id: f.account,
    })),
    f.offer
      ? sb.from("offer_ad_accounts").select("campaign_filter, meta_ad_accounts(account_id)").eq("offer_id", f.offer)
      : Promise.resolve({ data: [], error: null }),
    f.offer
      ? sb.from("offer_ad_accounts").select("offer_id, meta_ad_accounts(account_id)").eq("workspace_id", ws.id)
      : Promise.resolve({ data: [], error: null }),
    f.offer
      ? sb.from("offer_meta_bindings").select("offer_id, level, object_id, meta_ad_accounts(account_id)").eq("workspace_id", ws.id).eq("status", "confirmed")
      : Promise.resolve({ data: [], error: null }),
    timed("report.excluded", { offerScoped: !!f.offer }, () => sb.rpc("report_spend_excluded", { p_workspace: ws.id, p_from: f.from, p_to: f.to, p_currency: ws.currency })),
    f.offer ? loadPixelDerivation(sb, ws.id) : Promise.resolve(null),
    // Eventos do pixel (visualização de página / início de checkout). Opcional: sem a função, o funil usa o tracker.
    sb.rpc("report_pixel_rows", { p_workspace: ws.id, p_from: f.from, p_to: f.to, p_account_id: f.account, p_campaign_id: f.campaign, p_adset_id: f.adset, p_ad_id: f.ad }),
    // Mesmo gasto, sem conversão (moeda da conta, USD): o painel mostra US$ ao lado do valor em reais.
    sb.rpc("report_spend_rows", {
      p_workspace: ws.id, p_offer_ids: null, p_from: f.from, p_to: f.to, p_currency: null,
      p_account_id: f.account, p_campaign_id: f.campaign, p_adset_id: f.adset, p_ad_id: f.ad,
    }),
  ]);
  if (spend.error) throw new Error(`report_spend_rows: ${spend.error.message}`);
  if (orders.error) throw new Error(`report_order_rows: ${orders.error.message}`);
  if (offerLinks.error) throw new Error(`offer_ad_accounts: ${offerLinks.error.message}`);
  if (workspaceOfferLinks.error) throw new Error(`offer_ad_accounts ownership: ${workspaceOfferLinks.error.message}`);
  if (excluded.error) throw new Error(`report_spend_excluded: ${excluded.error.message}`);
  const rawSpendRows = attachPixelEvents((spend.data ?? []) as SpendRow[], pixelEvents.error ? null : ((pixelEvents.data ?? []) as PixelEventRow[]));
  const links = (offerLinks.data ?? []).map((row) => ({
    accountId: (row.meta_ad_accounts as unknown as { account_id: string } | null)?.account_id ?? "",
    campaignFilter: row.campaign_filter as string | null,
  })).filter((row): row is OfferSpendLink => !!row.accountId);
  const manualBindings = (bindingResult.data ?? []).map((row) => ({
    offerId: row.offer_id as string,
    accountId: (row.meta_ad_accounts as unknown as { account_id: string } | null)?.account_id ?? "",
    level: row.level as "campaign" | "adset",
    objectId: row.object_id as string,
  })).filter((row): row is OfferMetaBinding => !!row.accountId);
  // Pixel da oferta → conjuntos dela, automático. Sem pixel ligado a esta oferta, vale o que já existia.
  const pixelBindings = pixelScope?.bindings ?? [];
  const bindings = mergeBindings(manualBindings, pixelBindings);
  if (f.offer) {
    for (const accountId of new Set(pixelBindings.filter((b) => b.offerId === f.offer).map((b) => b.accountId))) {
      if (!links.some((link) => link.accountId === accountId)) links.push({ accountId, campaignFilter: null });
    }
  }
  const accountOfferIds = new Map<string, Set<string>>();
  for (const row of workspaceOfferLinks.data ?? []) {
    const accountId = (row.meta_ad_accounts as unknown as { account_id: string } | null)?.account_id ?? "";
    if (!accountId) continue;
    const offerIds = accountOfferIds.get(accountId) ?? new Set<string>();
    offerIds.add(row.offer_id as string);
    accountOfferIds.set(accountId, offerIds);
  }
  const exclusiveAccounts = links
    .map((link) => link.accountId)
    .filter((accountId) => accountOfferIds.get(accountId)?.size === 1);
  // Sem a tabela de vínculos manuais (offer_meta_bindings) o escopo continua valendo pelo pixel da oferta:
  // só volta ao modo antigo (por conta/nome) quando também não há nenhum vínculo por pixel.
  const bindingsUsable = !bindingResult.error || pixelBindings.length > 0;
  const scoped = f.offer
    ? bindingsUsable
      ? scopeOfferSpendRowsByBindings(rawSpendRows, f.offer, links.map((link) => link.accountId), bindings, exclusiveAccounts)
      : scopeOfferSpendRows(rawSpendRows, links, exclusiveAccounts)
    : { rows: rawSpendRows, pendingAccounts: [] as string[], confirmedAccounts: [] as string[] };
  /** Mesmo escopo de oferta do gasto diário, aplicado a linhas por hora (conjunto + hora). */
  const hourlyScope = <T extends ScopeKeys>(rows: T[]): T[] => {
    if (!f.offer) {
      const allowed = new Set(rawSpendRows.map((row) => row.account_id));
      return rows.filter((row) => allowed.has(row.account_id));
    }
    return (bindingsUsable
      ? scopeOfferSpendRowsByBindings(rows, f.offer, links.map((link) => link.accountId), bindings, exclusiveAccounts)
      : scopeOfferSpendRows(rows, links, exclusiveAccounts)).rows;
  };
  // Gasto + entrega (impressões, cliques, LPV, IC) no dia do WORKSPACE (soma das horas), não no dia da conta (EUA).
  const dayAligned = await loadWorkspaceDayDelivery(sb, ws, f, scoped.rows, f.offer ? hourlyScope : (rows) => rows, f.offer ? links.map((link) => link.accountId) : []);
  const spendRows = dayAligned ? dayAligned.rows : scoped.rows;
  const orderRows = (orders.data ?? []) as OrderRow[];
  const pre = totals(spendRows, orderRows);
  const safeAccounts = new Set(scoped.confirmedAccounts);
  const excludedSpend = ((excluded.data ?? []) as { account_id: string; currency: string; spend: number }[])
    .filter((row) => !f.offer || safeAccounts.has(row.account_id));
  const [other, resolvedSpendStatus] = await Promise.all([
    timed("report.other_costs", { offerScoped: !!f.offer }, () => sb.rpc("report_other_costs", {
      p_workspace: ws.id, p_offer_ids: offers, p_from: f.from, p_to: f.to, p_gross: pre.gross_revenue, p_sales: pre.approved_count,
    })),
    timed("report.spend_status", { offerScoped: !!f.offer }, () => loadSpendStatus(sb, ws, f, excludedSpend, scoped.pendingAccounts)),
  ]);
  const summary = totals(spendRows, orderRows, Number(other.data ?? 0));
  // Só as mesmas linhas (conta/campanha/conjunto/anúncio) que entraram no gasto em reais, e só contas em USD.
  const spendKey = (r: { account_id: string; campaign_id: string; adset_id: string; ad_id: string }) => `${r.account_id}|${r.campaign_id}|${r.adset_id}|${r.ad_id}`;
  const scopedKeys = new Set(spendRows.map(spendKey));
  const spendUsd: number | null = dayAligned ? dayAligned.spendUsd : spendNative.error
    ? null
    : Math.round(((spendNative.data ?? []) as (SpendRow & { currency: string })[])
        .filter((r) => r.currency === "USD" && scopedKeys.has(spendKey(r)))
        .reduce((a, r) => a + Number(r.spend ?? 0), 0) * 100) / 100;
  return {
    summary,
    spendUsd,
    tree: options.includeTree === false ? [] : buildTree(spendRows, orderRows),
    spendRows,
    orderRows,
    hourlyScope,
    /** Contas que entraram no gasto diário deste escopo. */
    hourlyAccounts: [...new Set(spendRows.map((row) => row.account_id))],
    /** true = gasto e entrega (impressões, cliques, LPV, IC) já estão no dia do workspace (soma das horas). */
    dayAligned: !!dayAligned,
    /** Visualizações de página e ICs do pixel da Meta no escopo; null = sem coleta (funil usa o tracker). */
    pixelFunnel: pixelFunnelOf(spendRows),
    excludedSpend,
    spendStatus: resolvedSpendStatus,
    scopeStatus: {
      pendingAccounts: scoped.pendingAccounts,
      includedCampaigns: [...new Set(spendRows.map((row) => row.campaign_id))],
    },
  };
  });
}

/**
 * Gasto e entrega da Meta no dia do WORKSPACE. A Meta entrega o diário por dia da CONTA (EUA, 2–5 h atrás de São Paulo):
 * "hoje" em São Paulo mostrava só o pedaço datado de hoje lá. As horas (já convertidas para o fuso do workspace) trazem
 * impressões, cliques, cliques no link, LPV, IC e gasto; os totais por conjunto vêm delas e os anúncios recebem a parte
 * proporcional ao diário (ver core/aligned-delivery). Mesma regra de cobertura/atraso do gasto por hora dos cartões:
 * só vale se as horas cobrem o período inteiro (com entrega preenchida) e, em período com hoje, não estão atrasadas.
 * null = segue o diário (inclusive com filtro de anúncio, que não existe por hora). Qualquer falha também devolve null.
 */
export async function loadWorkspaceDayDelivery(sb: Db, ws: Workspace, f: Filters, dailyRows: SpendRow[], scope: HourlyScope["scope"], linkedAccounts: string[]): Promise<{ rows: SpendRow[]; spendUsd: number } | null> {
  if (f.ad) return null;
  try {
    const { data, error } = await sb.rpc("report_hourly_rows", {
      p_workspace: ws.id, p_from: f.from, p_to: f.to, p_currency: ws.currency,
      p_account_id: f.account, p_campaign_id: f.campaign, p_adset_id: f.adset,
    });
    if (error) return null;
    const hourly = scope((data ?? []) as (HourlyAdsetRow & ScopeKeys)[]);
    const accounts = [...new Set([...dailyRows.map((r) => r.account_id), ...hourly.map((r) => r.account_id), ...linkedAccounts])];
    if (!accounts.length) return null;
    // Cobertura: cada conta precisa ter horas COM entrega preenchida desde o início do período (o 1º dia pode vir incompleto: +1).
    const firsts = await Promise.all(accounts.map(async (accountId) => {
      const { data: first, error: e } = await sb.from("meta_insights_hourly").select("date").eq("workspace_id", ws.id).eq("account_id", accountId).not("link_clicks", "is", null).order("date", { ascending: true }).limit(1);
      if (e) throw new Error(e.message);
      return (first?.[0]?.date as string | undefined) ?? null;
    }));
    // Conta sem gasto no diário nem horas no período é ignorada; as demais precisam ter entrega por hora desde o início do período.
    let covered = "0000-00-00";
    for (const [i, accountId] of accounts.entries()) {
      const needed = dailyRows.some((r) => r.account_id === accountId && Number(r.spend ?? 0) > 0) || hourly.some((r) => r.account_id === accountId);
      if (!needed) continue;
      if (!firsts[i]) return null;
      if (firsts[i]! > covered) covered = firsts[i]!;
    }
    if (covered !== "0000-00-00" && addDays(covered, 1) > f.from) return null;
    const hourlySum = Math.round(hourly.reduce((a, r) => a + Number(r.spend ?? 0), 0) * 100) / 100;
    const dailySum = dailyRows.reduce((a, r) => a + Number(r.spend ?? 0), 0);
    // A Meta atrasa o detalhamento por hora: em período com HOJE, horas abaixo do diário = atrasadas, vale o diário.
    if (f.to >= todayIn(ws.timezone) && hourlySum + 0.005 < dailySum) return null;
    // Dias vizinhos (dia da conta ≠ dia do workspace nas pontas): dão os pesos por anúncio e a identidade de conjuntos sem linha no período.
    let templates: SpendRow[] = [];
    if (hourly.length) {
      const { data: near } = await sb.rpc("report_spend_rows", {
        p_workspace: ws.id, p_offer_ids: null, p_from: addDays(f.from, -1), p_to: addDays(f.to, 1), p_currency: ws.currency,
        p_account_id: f.account, p_campaign_id: f.campaign, p_adset_id: f.adset, p_ad_id: null,
      });
      templates = (near ?? []) as SpendRow[];
    }
    return { rows: alignDeliveryToWorkspaceDay(dailyRows, hourly, templates), spendUsd: hourlyUsdSpend(hourly) };
  } catch {
    return null;
  }
}

type HourlySpendRow = ScopeKeys & { hour: number | string; spend: number | string | null };
export type HourlyScope = { scope: <T extends ScopeKeys>(rows: T[]) => T[]; accounts: string[] };

const brDay = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;

/**
 * Gasto por hora do dia no período e no escopo da oferta. O gráfico só vale a partir do primeiro dia com gasto por hora
 * sincronizado (em TODAS as contas do escopo); antes disso o faturamento seria comparado com gasto que não existe.
 * Qualquer falha (tabela ausente, Meta sem dado) devolve "sem gasto por hora" em vez de derrubar o Resumo.
 */
async function loadHourlySpend(sb: Db, ws: Workspace, f: Filters, hourly: HourlyScope, byAdset?: AdsetSpendEntry[]): Promise<HourlyInput> {
  if (f.ad) return { spendByHour: null, from: null, note: "O gasto por hora existe até o nível do conjunto de anúncios. Remova o filtro de anúncio para ver o lucro por hora." };
  if (!hourly.accounts.length) return { spendByHour: null, from: null };
  try {
    const firsts = await Promise.all(hourly.accounts.map(async (accountId) => {
      const { data, error } = await sb.from("meta_insights_hourly").select("date").eq("workspace_id", ws.id).eq("account_id", accountId).order("date", { ascending: true }).limit(1);
      if (error) throw new Error(error.message);
      return (data?.[0]?.date as string | undefined) ?? null;
    }));
    if (firsts.some((value) => value == null)) return { spendByHour: null, from: null };
    // O primeiro dia sincronizado pode ter horas faltando (conversão de fuso): o gráfico começa no dia seguinte.
    const covered = addDays(firsts.reduce((a, b) => (a! > b! ? a : b))!, 1);
    const from = covered > f.from ? covered : f.from;
    if (from > f.to) return { spendByHour: null, from: null, note: `O gasto por hora está disponível a partir de ${brDay(covered)}. Escolha um período que inclua essa data.` };
    const { data, error } = await sb.rpc("report_hourly_spend", {
      p_workspace: ws.id, p_from: from, p_to: f.to, p_currency: ws.currency,
      p_account_id: f.account, p_campaign_id: f.campaign, p_adset_id: f.adset,
    });
    if (error) throw new Error(error.message);
    const spendByHour = Array.from({ length: 24 }, () => 0);
    for (const row of hourly.scope(((data ?? []) as HourlySpendRow[]))) {
      const hour = Number(row.hour);
      if (hour >= 0 && hour < 24) spendByHour[hour] += Number(row.spend ?? 0);
      if (byAdset) byAdset.push({ accountId: row.account_id, campaignId: row.campaign_id, adsetId: row.adset_id, spend: Number(row.spend ?? 0) });
    }
    return { spendByHour, from, note: from > f.from ? `Gasto por hora disponível desde ${brDay(covered)}: o gráfico considera só de ${brDay(from)} em diante.` : null };
  } catch {
    return { spendByHour: null, from: null };
  }
}

/**
 * Gasto por conjunto no dia do workspace (soma das horas), para a tabela do Meta Ads bater com os cartões do Resumo.
 * Mesma regra dos cartões: só vale se o gasto por hora cobre o período inteiro e não está atrasado (período com hoje).
 * null = sem gasto por hora válido: a tabela segue o gasto diário da Meta.
 */
export async function loadAlignedAdsetSpend(sb: Db, ws: Workspace, f: Filters, report: { hourlyScope: HourlyScope["scope"]; hourlyAccounts: string[]; summary: { spend: number } }): Promise<AdsetSpendEntry[] | null> {
  const entries: AdsetSpendEntry[] = [];
  const hourly = await loadHourlySpend(sb, ws, f, { scope: report.hourlyScope, accounts: report.hourlyAccounts }, entries);
  if (!hourly.spendByHour || hourly.from !== f.from) return null;
  const sum = Math.round(hourly.spendByHour.reduce((a, b) => a + b, 0) * 100) / 100;
  if (f.to >= todayIn(ws.timezone) && sum < report.summary.spend) return null;
  return entries;
}

export async function loadSummaryAnalytics(sb: Db, ws: Workspace, f: Filters, summary: ReturnType<typeof totals>, spendReliable = true, metaPixel: { pageviews: number; checkouts: number } | null = null, hourlyScope: HourlyScope | null = null) {
  return timed("summary.analytics", { offerScoped: !!f.offer }, async () => {
  const { start, end } = dayRangeUtc(f.from, f.to, ws.timezone);
  const fields = "id,status,currency,gross_amount,base_amount,net_amount,fees,payment_method,product_external_id,product_name,offer_type,paid_at,provider_created_at";
  let paidQuery = sb.from("orders").select(fields)
    .eq("workspace_id", ws.id)
    .neq("source", "test")
    .in("status", ["paid", "refund_requested", "disputed", "refunded", "chargedback"])
    .gte("paid_at", start).lt("paid_at", end)
    .limit(5000);
  let attemptsQuery = sb.from("orders").select(fields)
    .eq("workspace_id", ws.id)
    .neq("source", "test")
    .gte("provider_created_at", start).lt("provider_created_at", end)
    .limit(5000);
  let sessionsQuery = sb.from("tracking_sessions").select("pageviews,checkout_clicks,utm_source,fbclid,fbc")
    .eq("workspace_id", ws.id)
    .gte("first_seen_at", start).lt("first_seen_at", end)
    .limit(5000);
  if (f.offer) {
    paidQuery = paidQuery.eq("offer_id", f.offer);
    attemptsQuery = attemptsQuery.eq("offer_id", f.offer);
    sessionsQuery = sessionsQuery.eq("offer_id", f.offer);
  }
  const [paidResult, attemptsResult, sessionsResult, hourly] = await Promise.all([
    paidQuery, attemptsQuery, sessionsQuery,
    hourlyScope ? loadHourlySpend(sb, ws, f, hourlyScope) : Promise.resolve(null),
  ]);
  if (paidResult.error) throw new Error(`summary paid orders: ${paidResult.error.message}`);
  if (attemptsResult.error) throw new Error(`summary attempts: ${attemptsResult.error.message}`);
  if (sessionsResult.error) throw new Error(`summary sessions: ${sessionsResult.error.message}`);
  // Pedidos em outra moeda (ex.: USD) entram convertidos para a moeda do workspace, como o relatório principal.
  const rawPaid = (paidResult.data ?? []) as unknown as SummaryOrder[];
  const rawAttempts = (attemptsResult.data ?? []) as unknown as SummaryOrder[];
  const foreign = [...new Set([...rawPaid, ...rawAttempts].map((o) => o.currency).filter((c): c is string => !!c && c !== ws.currency))];
  let fxRates: FxRate[] = [];
  if (foreign.length) {
    const { data } = await sb.from("fx_rates").select("currency, date, rate").in("currency", foreign).order("date", { ascending: false }).limit(400);
    fxRates = ((data ?? []) as { currency: string; date: string; rate: number | string }[]).map((r) => ({ currency: r.currency, date: r.date, rate: Number(r.rate) }));
  }
  const paidOrders = convertOrders(rawPaid, ws.currency, fxRates, ws.timezone);
  const attempts = convertOrders(rawAttempts, ws.currency, fxRates, ws.timezone);
  const ids = [...new Set([...paidOrders, ...attempts].map((order) => order.id))];
  const attributionResult = ids.length
    ? await sb.from("order_attribution").select("order_id,utm_source,attribution_status,account_id,campaign_id,campaign_name,ad_id").in("order_id", ids)
    : { data: [], error: null };
  if (attributionResult.error) throw new Error(`summary attribution: ${attributionResult.error.message}`);
  const attributions = (attributionResult.data ?? []) as SummaryAttribution[];
  const attributionByOrder = new Map(attributions.map((item) => [item.order_id, item]));
  const orderMatches = (order: SummaryOrder) => {
    const attribution = attributionByOrder.get(order.id);
    if (f.account && attribution?.account_id !== f.account) return false;
    if (f.source && attribution?.utm_source?.toLocaleLowerCase("pt-BR") !== f.source.toLocaleLowerCase("pt-BR")) return false;
    return true;
  };
  const scopedPaid = paidOrders.filter(orderMatches);
  const scopedAttempts = attempts.filter(orderMatches);
  const scopedIds = new Set([...scopedPaid, ...scopedAttempts].map((order) => order.id));
  // Gasto do período no fuso do WORKSPACE (soma das horas). O gasto diário da Meta vem por dia da CONTA (Nova York), que
  // começa 2–3 h depois do dia de São Paulo: sem este ajuste os cartões ficavam abaixo do gráfico por hora e o lucro, otimista.
  // Só vale quando o gasto por hora cobre o período inteiro; senão (ou com filtro de anúncio) segue o gasto diário.
  const hourlySum = hourly?.spendByHour && hourly.from === f.from
    ? Math.round(hourly.spendByHour.reduce((a, b) => a + b, 0) * 100) / 100
    : null;
  // A Meta atrasa o detalhamento por hora (às vezes horas depois do gasto diário). Em período que inclui HOJE, se a soma
  // das horas ficou abaixo do gasto diário, o por-hora está atrasado: vale o diário (antes os cartões mostravam R$ 0).
  const hourlyLagging = hourlySum != null && f.to >= todayIn(ws.timezone) && hourlySum + 0.005 < summary.spend;
  const alignedSpend = hourlyLagging ? null : hourlySum;
  return { ...buildSummaryAnalytics({
    paidOrders: scopedPaid,
    attempts: scopedAttempts,
    attributions: attributions.filter((item) => scopedIds.has(item.order_id)),
    // O funil é "Meta Ads": só sessões que vieram de anúncio (sem acesso direto, orgânico ou teste sem origem).
    sessions: ((sessionsResult.data ?? []) as SummarySession[]).filter(isMetaSession),
    clicks: spendReliable ? summary.clicks : null,
    metaPixel: spendReliable ? metaPixel : null,
    approvedCount: summary.approved_count,
    hourly: hourlyLagging && hourly ? { ...hourly, note: "A Meta ainda não liberou o gasto por hora de hoje: os cartões usam o gasto diário e o gráfico por hora completa em algumas horas." } : hourly,
    timezone: ws.timezone,
  }), alignedSpend };
  });
}

async function loadSpendStatus(sb: Db, ws: Workspace, f: Filters, excluded: { account_id: string; currency: string; spend: number }[], pendingAssociations: string[]) {
  const accountsQ = f.offer
    ? sb.from("offer_ad_accounts").select("meta_ad_accounts(account_id, last_error)").eq("offer_id", f.offer)
    : sb.from("meta_ad_accounts").select("account_id, last_error").eq("workspace_id", ws.id).eq("active", true);
  const [accounts, jobs, pixelLinks] = await Promise.all([
    accountsQ,
    sb.from("sync_jobs").select("params").eq("workspace_id", ws.id).eq("kind", "meta_insights").in("status", ["success", "partial"]).order("started_at", { ascending: false }).limit(500),
    f.offer ? sb.from("offer_pixels").select("pixel_id", { count: "exact", head: true }).eq("offer_id", f.offer).eq("active", true) : Promise.resolve({ count: 0 }),
  ]);
  type Acc = { account_id: string; last_error: string | null };
  const rows = (accounts.data ?? []) as unknown[];
  const list = (f.offer ? rows.map((r) => (r as { meta_ad_accounts: Acc | null }).meta_ad_accounts).filter(Boolean) : rows) as Acc[];
  const scoped = f.account ? list.filter((a) => a.account_id === f.account) : list;
  const windows = (jobs.data ?? [])
    .map((j) => j.params as { since?: string; until?: string } | null)
    .filter((p): p is { since: string; until: string } => !!p?.since && !!p?.until);
  return spendStatus({ accounts: scoped, syncedWindows: windows, excluded, pendingAssociations, offerScope: !!f.offer, offerHasPixel: (pixelLinks.count ?? 0) > 0, from: f.from, to: f.to, today: todayIn(ws.timezone) });
}

/**
 * Orçamento/lance, vídeo e alcance deduplicado. Opcional: se as tabelas ainda
 * não existirem (migration pendente) ou a consulta falhar, volta vazio e a
 * interface mostra N/D — nunca derruba gasto/vendas.
 */
export async function loadMetaAdvanced(sb: Db, ws: Workspace, f: Filters) {
  const [campaigns, adsets, video, reach, fxRows, fxAccounts] = await Promise.all([
    sb.from("meta_campaigns").select("account_id, campaign_id, name, effective_status, daily_budget_minor, lifetime_budget_minor, bid_strategy, currency, meta_updated_time").eq("workspace_id", ws.id).limit(5000),
    sb.from("meta_adsets").select("account_id, campaign_id, adset_id, name, effective_status, daily_budget_minor, lifetime_budget_minor, bid_strategy, bid_amount_minor, bid_constraints, optimization_goal, billing_event, promoted_object, currency, meta_updated_time").eq("workspace_id", ws.id).limit(5000),
    sb.rpc("report_video_rows", { p_workspace: ws.id, p_from: f.from, p_to: f.to, p_account_id: f.account }),
    sb.from("meta_reach_period").select("level, object_id, reach, frequency").eq("workspace_id", ws.id).eq("since", f.from).eq("until", f.to).limit(10000),
    sb.from("fx_rates").select("currency, rate").order("date", { ascending: false }).limit(60),
    sb.from("meta_ad_accounts").select("currency, fx_rate").eq("workspace_id", ws.id),
  ]);
  const errors = [campaigns.error, adsets.error, video.error, reach.error].filter(Boolean).map((e) => e!.message);
  // Orçamento e lance aparecem na moeda do workspace: PTAX mais recente (a mesma do gasto); câmbio manual da conta se não houver.
  const rates: Record<string, number> = {};
  for (const row of fxAccounts.data ?? []) if (row.currency && Number(row.fx_rate) > 0) rates[row.currency as string] = Number(row.fx_rate);
  const seen = new Set<string>();
  for (const row of fxRows.data ?? []) {
    const currency = row.currency as string;
    if (seen.has(currency) || !(Number(row.rate) > 0)) continue;
    seen.add(currency);
    rates[currency] = Number(row.rate);
  }
  return {
    fx: { target: ws.currency, rates },
    campaigns: (campaigns.data ?? []) as CampaignConfig[],
    adsets: (adsets.data ?? []) as AdsetConfig[],
    video: (video.data ?? []) as VideoRow[],
    reach: (reach.data ?? []) as { level: ReachLevel; object_id: string; reach: number | null; frequency: number | string | null }[],
    errors,
  };
}

export async function listOffers(sb: Db, wsId: string) {
  const { data } = await sb.from("offers").select("id, name, slug, status, currency, checkout_url, landing_url, created_at").eq("workspace_id", wsId).order("created_at");
  return data ?? [];
}

export async function listAccounts(sb: Db, wsId: string) {
  const { data } = await sb.from("meta_ad_accounts").select("id, account_id, account_name, currency, timezone, active, last_sync_at, last_error").eq("workspace_id", wsId).order("account_name");
  return data ?? [];
}

export async function listOfferAccounts(sb: Db, offerId: string) {
  const { data, error } = await sb
    .from("offer_ad_accounts")
    .select("campaign_filter, meta_ad_accounts(id, account_id, account_name, currency, timezone, active, last_sync_at, last_error)")
    .eq("offer_id", offerId);
  if (error) throw new Error(`offer_ad_accounts: ${error.message}`);
  type Account = Awaited<ReturnType<typeof listAccounts>>[number] & { campaign_filter: string | null };
  return (data ?? [])
    .map((row) => ({ ...(row.meta_ad_accounts as unknown as Omit<Account, "campaign_filter">), campaign_filter: row.campaign_filter as string | null }))
    .filter((row): row is Account => !!row.account_id);
}

/** Opções dos filtros de campanha/conjunto/anúncio a partir do catálogo. */
export async function catalogOptions(sb: Db, wsId: string, f: Filters) {
  return timed("catalog.options", { accountScoped: !!f.account }, async () => {
  let q = sb.from("meta_ads").select("campaign_id, campaign_name, adset_id, adset_name, ad_id, ad_name").eq("workspace_id", wsId).limit(2000);
  if (f.account) q = q.eq("account_id", f.account);
  const { data } = await q;
  const rows = data ?? [];
  const uniq = (key: "campaign" | "adset" | "ad", filter?: (r: (typeof rows)[number]) => boolean) =>
    [...new Map(rows.filter(filter ?? (() => true)).map((r) => [r[`${key}_id`], r[`${key}_name`] ?? r[`${key}_id`]])).entries()].map(([id, name]) => ({ id, name }));
  return {
    campaigns: uniq("campaign"),
    adsets: uniq("adset", (r) => !f.campaign || r.campaign_id === f.campaign),
    ads: uniq("ad", (r) => (!f.campaign || r.campaign_id === f.campaign) && (!f.adset || r.adset_id === f.adset)),
  };
  });
}

export function filtersToQuery(f: Partial<Filters>, extra: Record<string, string | null | undefined> = {}) {
  const q = new URLSearchParams();
  const put = (k: string, v: string | null | undefined) => v && q.set(k, v);
  if (f.preset === "custom") {
    put("from", f.from);
    put("to", f.to);
  } else put("preset", f.preset);
  put("offer", f.offer);
  put("account", f.account);
  put("source", f.source);
  put("campaign", f.campaign);
  put("adset", f.adset);
  put("ad", f.ad);
  put("status", f.status);
  for (const [k, v] of Object.entries(extra)) put(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
}

-- Entrega e conversão da Meta por HORA (nível conjunto), no fuso do WORKSPACE, para que impressões, cliques, cliques no link,
-- visualizações da página de destino e inícios de checkout caiam no MESMO dia do gasto por hora (e não no dia da conta, EUA).
-- Aditiva: 3 colunas novas (NULL = hora sincronizada antes desta migração ≠ 0) e 1 função nova. Nada existente é alterado.
-- Reversão: ver bloco "ROLLBACK" no fim do arquivo.

alter table utmfy.meta_insights_hourly
  add column if not exists link_clicks bigint,
  add column if not exists landing_page_views numeric,
  add column if not exists initiate_checkouts numeric;

-- Somas por conjunto no período (dias do workspace). `spend` já na moeda pedida; `spend_native` na moeda da conta.
create or replace function utmfy.report_hourly_rows(
  p_workspace uuid, p_from date, p_to date, p_currency text default null,
  p_account_id text default null, p_campaign_id text default null, p_adset_id text default null
) returns table (
  account_id text, campaign_id text, campaign_name text, adset_id text, currency text,
  spend numeric, spend_native numeric, impressions bigint, clicks bigint, link_clicks bigint,
  landing_page_views numeric, initiate_checkouts numeric
) language sql stable security invoker set search_path = utmfy as $$
  with rows as (
    select h.*, utmfy.fx_for(h.currency, h.date, p_currency, a.fx_rate) as fx
      from utmfy.meta_insights_hourly h
      left join utmfy.meta_ad_accounts a on a.workspace_id = h.workspace_id and a.account_id = h.account_id
     where h.workspace_id = p_workspace
       and h.date between p_from and p_to
       and (p_account_id is null or h.account_id = p_account_id)
       and (p_campaign_id is null or h.campaign_id = p_campaign_id)
       and (p_adset_id is null or h.adset_id = p_adset_id)
  ),
  -- Arredonda por conjunto E hora (igual a report_hourly_spend) para os totais baterem ao centavo com o gráfico por hora.
  per_hour as (
    select r.account_id, r.campaign_id, max(r.campaign_name) as campaign_name, r.adset_id, max(r.currency) as currency,
           round(coalesce(sum(r.spend * r.fx), 0), 2) as spend, round(coalesce(sum(r.spend), 0), 2) as spend_native,
           coalesce(sum(r.impressions), 0) as impressions, coalesce(sum(r.clicks), 0) as clicks,
           coalesce(sum(r.link_clicks), 0) as link_clicks, coalesce(sum(r.landing_page_views), 0) as landing_page_views,
           coalesce(sum(r.initiate_checkouts), 0) as initiate_checkouts
      from rows r
     where r.fx is not null
     group by r.account_id, r.campaign_id, r.adset_id, r.hour
  )
  select p.account_id, p.campaign_id, max(p.campaign_name), p.adset_id, max(p.currency),
         sum(p.spend), sum(p.spend_native), sum(p.impressions)::bigint, sum(p.clicks)::bigint,
         sum(p.link_clicks)::bigint, sum(p.landing_page_views), sum(p.initiate_checkouts)
    from per_hour p
   group by p.account_id, p.campaign_id, p.adset_id
$$;
grant execute on function utmfy.report_hourly_rows(uuid, date, date, text, text, text, text) to authenticated, service_role;

notify pgrst, 'reload schema';

-- ROLLBACK (manual, se necessário):
-- drop function utmfy.report_hourly_rows(uuid, date, date, text, text, text, text);
-- alter table utmfy.meta_insights_hourly drop column link_clicks, drop column landing_page_views, drop column initiate_checkouts;

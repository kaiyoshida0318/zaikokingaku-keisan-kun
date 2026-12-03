-- =====================================================================
-- 在庫金額計算くん 用の追加テーブル・関数
-- 先に入庫一括の supabase/cost_lots.sql を実行してから、このファイルを実行してください。
-- 何度実行しても大丈夫です。
-- =====================================================================

-- 商品コード（小文字）で絞り込めるように生成列を追加
alter table public.cost_lots
  add column if not exists product_code_lc text generated always as (lower(product_code)) stored;
create index if not exists cost_lots_product_code_lc_idx
  on public.cost_lots (product_code_lc, received_at, id);

-- 旧原価在庫のメモ用：旧NE原価（バックアップから import_pre_app_cost.sql で入れる。計算には使わない）
alter table public.cost_lots add column if not exists pre_app_cost numeric(14, 4);

-- 日次スナップショット（月末の棚卸金額の控え）
create table if not exists public.cost_inventory_snapshots (
  snapshot_date       date primary key,               -- JSTの日付。同じ日は上書き
  taken_at            timestamptz not null default now(),
  source              text not null default 'manual', -- manual / cron
  total_value_jpy     numeric not null default 0,
  total_qty           bigint not null default 0,
  product_count       integer not null default 0,
  needs_review_count  integer not null default 0,
  items               jsonb not null default '[]'::jsonb  -- [{"c":"code","q":10,"v":1234}]
);

alter table public.cost_inventory_snapshots enable row level security;
drop policy if exists cost_inventory_snapshots_authenticated_all on public.cost_inventory_snapshots;
create policy cost_inventory_snapshots_authenticated_all
  on public.cost_inventory_snapshots for all to authenticated using (true) with check (true);
grant select, insert, update, delete on public.cost_inventory_snapshots to authenticated, service_role;

-- 便ごとの残り
create or replace view public.cost_inventory_by_shipment
with (security_invoker = true) as
select
  l.shipment_id,
  min(l.received_at)                                         as received_at,
  count(*)::integer                                          as product_count,
  sum(l.qty_in)::integer                                     as qty_in,
  sum(l.qty_remaining)::integer                              as qty_remaining,
  round(sum(l.qty_in * coalesce(l.unit_cost, 0)), 0)         as value_in_jpy,
  round(sum(l.qty_remaining * coalesce(l.unit_cost, 0)), 0)  as value_remaining_jpy,
  bool_or(l.needs_review)                                    as needs_review
from public.cost_lots l
where l.lot_type = 'shipment'
group by l.shipment_id;

grant select on public.cost_inventory_by_shipment to authenticated, service_role;

-- 便が1つでもある商品コード（照合の対象）
create or replace function public.cost_lot_product_codes()
returns setof text
language sql
stable
as $$
  select max(product_code) from public.cost_lots group by lower(product_code) order by 1;
$$;

grant execute on function public.cost_lot_product_codes() to authenticated, service_role;

-- 今日（JST）のスナップショットを保存する関数 cost_take_snapshot は、店舗別の内訳と一緒にこのファイルの最後で定義しています。

-- =====================================================================
-- 店舗（ゆかい屋 / KAIRY(Yahoo) など）
--   NEの商品分類タグ（goods_tag）を照合のたびに cost_product_tags に保存し、
--   cost_store_rules の「タグ → 店舗」で商品ごとの店舗を決める。
--   ルールは Supabase の Table Editor で cost_store_rules を編集すれば変えられる（次の画面更新から反映）。
-- =====================================================================

-- タグ → 店舗のルール（タグ名が商品分類タグに含まれていれば、その店舗）
create table if not exists public.cost_store_rules (
  tag         text primary key,
  store       text not null,
  sort_order  integer not null default 0,   -- 画面の並び順（小さいほど先）
  updated_at  timestamptz not null default now()
);

insert into public.cost_store_rules (tag, store, sort_order) values
  ('自社出荷商品',       'ゆかい屋', 1),
  ('STOCKCREW連携対象', 'KAIRY(Yahoo)', 2),
  ('SCハード資材発送',   'KAIRY(Yahoo)', 2)
on conflict (tag) do nothing;

-- 商品ごとのNE商品分類タグ（照合のたびに上書き）
create table if not exists public.cost_product_tags (
  product_code_lc  text primary key,
  product_code     text not null,
  goods_tag        text,
  updated_at       timestamptz not null default now()
);

-- NEの代表商品コード（照合のたびに上書き）。代表商品コードの初期値に使う
alter table public.cost_product_tags add column if not exists ne_rep_code text;

alter table public.cost_store_rules  enable row level security;
alter table public.cost_product_tags enable row level security;
drop policy if exists cost_store_rules_authenticated_all on public.cost_store_rules;
create policy cost_store_rules_authenticated_all
  on public.cost_store_rules for all to authenticated using (true) with check (true);
drop policy if exists cost_product_tags_authenticated_all on public.cost_product_tags;
create policy cost_product_tags_authenticated_all
  on public.cost_product_tags for all to authenticated using (true) with check (true);
grant select, insert, update, delete on public.cost_store_rules, public.cost_product_tags to authenticated, service_role;

-- 照合から呼ぶ：商品分類タグをまとめて保存
-- p = { "tags": [{"product_code": "abc", "goods_tag": "自社出荷商品,...", "rep_code": "NEの代表商品コード"}] }
-- rep_code がない呼び出し（古い ne-sync-worker）では、保存済みの代表商品コードをそのまま残す
create or replace function public.cost_upsert_product_tags(p jsonb)
returns integer
language sql
as $$
  with src as (
    select distinct on (lower(x->>'product_code'))
           lower(x->>'product_code') as lc,
           x->>'product_code'        as code,
           nullif(x->>'goods_tag', '') as tag,
           (x ? 'rep_code')                  as has_rep,
           nullif(btrim(x->>'rep_code'), '') as rep
      from jsonb_array_elements(coalesce(p->'tags', '[]'::jsonb)) x
     where coalesce(x->>'product_code', '') <> ''
  ), up as (
    insert into public.cost_product_tags as t (product_code_lc, product_code, goods_tag, ne_rep_code, updated_at)
    select lc, code, tag, rep, now() from src
    on conflict (product_code_lc) do update set
      product_code = excluded.product_code,
      goods_tag = excluded.goods_tag,
      ne_rep_code = case
        when (select s.has_rep from src s where s.lc = excluded.product_code_lc) then excluded.ne_rep_code
        else t.ne_rep_code end,
      updated_at = now()
    returning 1
  )
  select count(*)::integer from up;
$$;

grant execute on function public.cost_upsert_product_tags(jsonb) to authenticated, service_role;

-- 便のある商品ごとの店舗。ルールに当たらなければ null（未設定）、違う店舗に2つ以上当たれば「複数」
create or replace view public.cost_product_store
with (security_invoker = true) as
select
  c.product_code_lc,
  t.goods_tag,
  case count(distinct r.store)
    when 0 then null
    when 1 then max(r.store)
    else '複数'
  end                                                   as store,
  string_agg(distinct r.store, ' / ')                   as matched_stores
from (select distinct lower(product_code) as product_code_lc from public.cost_lots) c
left join public.cost_product_tags t on t.product_code_lc = c.product_code_lc
left join public.cost_store_rules r on t.goods_tag is not null and position(r.tag in t.goods_tag) > 0
group by c.product_code_lc, t.goods_tag;

grant select on public.cost_product_store to authenticated, service_role;

-- スナップショットにも店舗別の内訳を残す
-- by_store = {"ゆかい屋": {"v": 金額, "q": 個数, "n": 商品数}, "KAIRY(Yahoo)": {...}, "未設定": {...}}
alter table public.cost_inventory_snapshots
  add column if not exists by_store jsonb not null default '{}'::jsonb;

create or replace function public.cost_take_snapshot(p_source text default 'manual')
returns jsonb
language plpgsql
as $$
declare
  v_date  date := (now() at time zone 'Asia/Tokyo')::date;
  v_row   public.cost_inventory_snapshots;
begin
  with inv as (
    select i.product_code, i.qty, i.value_jpy, i.needs_review,
           coalesce(s.store, '未設定') as store
      from public.cost_inventory_by_product i
      left join public.cost_product_store s on s.product_code_lc = i.product_code_lc
  ), per_store as (
    select coalesce(
             jsonb_object_agg(store, jsonb_build_object('v', v, 'q', q, 'n', n)),
             '{}'::jsonb) as by_store
      from (
        select store, sum(value_jpy) as v, sum(qty) as q, count(*) as n
          from inv where qty > 0 group by store
      ) g
  )
  insert into public.cost_inventory_snapshots as s (
    snapshot_date, taken_at, source, total_value_jpy, total_qty,
    product_count, needs_review_count, items, by_store)
  select
    v_date, now(), coalesce(p_source, 'manual'),
    coalesce(sum(value_jpy), 0),
    coalesce(sum(qty), 0),
    count(*) filter (where qty > 0),
    count(*) filter (where qty > 0 and needs_review),
    coalesce(
      jsonb_agg(jsonb_build_object('c', product_code, 'q', qty, 'v', value_jpy, 's', store)
                order by value_jpy desc) filter (where qty > 0),
      '[]'::jsonb),
    (select by_store from per_store)
  from inv
  on conflict (snapshot_date) do update set
    taken_at = excluded.taken_at,
    source = excluded.source,
    total_value_jpy = excluded.total_value_jpy,
    total_qty = excluded.total_qty,
    product_count = excluded.product_count,
    needs_review_count = excluded.needs_review_count,
    items = excluded.items,
    by_store = excluded.by_store
  returning * into v_row;

  return jsonb_build_object(
    'snapshot_date', v_row.snapshot_date,
    'total_value_jpy', v_row.total_value_jpy,
    'total_qty', v_row.total_qty,
    'product_count', v_row.product_count,
    'needs_review_count', v_row.needs_review_count,
    'by_store', v_row.by_store
  );
end;
$$;

grant execute on function public.cost_take_snapshot(text) to authenticated, service_role;

-- =====================================================================
-- 在庫推移(表)の「増減・入庫・出荷」：記録（スナップショット）ごとに、前回の記録からの出入りの金額を照合ログから合計する
--   received_value = 入庫一括で登録した分（数量 × 便の原価）
--   adjusted_value = 在庫増の調整（返品・棚卸増など）
--   opening_value  = 旧原価在庫の登録
--   shipped_value  = 古い便から差し引いた分＝出荷（先入先出の原価）
--   過去の便の原価だけの登録（event = 'backfill'）は実際の入出荷ではないので数えない
--   金額を記録する前のログが混じる期間は *_complete = false（画面では「—」）
-- 金額の列は入庫一括の cost_lots.sql でも足すが、先にこちらを実行しても動くようにここでも足す
-- =====================================================================
alter table public.cost_stock_log
  add column if not exists added_value    numeric,
  add column if not exists adjusted_value numeric,
  add column if not exists opening_value  numeric,
  add column if not exists consumed_value numeric;

create index if not exists cost_stock_log_logged_at_idx on public.cost_stock_log (logged_at);

drop view if exists public.cost_snapshot_movements;
create view public.cost_snapshot_movements
with (security_invoker = true) as
with s as (
  select snapshot_date, taken_at, lag(taken_at) over (order by snapshot_date) as prev_at
    from public.cost_inventory_snapshots
), l as (
  select * from public.cost_stock_log where event <> 'backfill'
)
select
  s.snapshot_date,
  s.prev_at,
  coalesce(sum(l.added_value), 0)    as received_value,
  coalesce(sum(l.adjusted_value), 0) as adjusted_value,
  coalesce(sum(l.opening_value), 0)  as opening_value,
  coalesce(sum(l.consumed_value), 0) as shipped_value,
  -- 金額を記録する前のログ（数量はあるのに金額が空）が混じっていないか
  not coalesce(bool_or(
    (l.added > 0 and l.added_value is null) or (l.adjusted > 0 and l.adjusted_value is null)
    or (l.opening > 0 and l.opening_value is null) or (l.consumed > 0 and l.consumed_value is null)
  ), false) as values_complete
from s
left join l on s.prev_at is not null and l.logged_at > s.prev_at and l.logged_at <= s.taken_at
group by s.snapshot_date, s.prev_at;

grant select on public.cost_snapshot_movements to authenticated, service_role;

-- =====================================================================
-- 代表商品コード
--   同じ商品で型番（色・サイズ・入数など）が分かれているものを、1つの「代表商品コード」でくくる。
--   決まり方（上が優先）：
--     1. 画面で直した値（このテーブル cost_product_groups）
--     2. NEの代表商品コード（cost_product_tags.ne_rep_code。照合のたびにNEから取ってくる）
--     3. 商品コードそのもの（1商品だけの代表商品）
--   画面で直した値を消す（空欄で保存する）と行が消えて、2 → 3 の順に戻る。
-- =====================================================================
create table if not exists public.cost_product_groups (
  product_code_lc  text primary key,          -- 商品コード（小文字）
  rep_code         text not null,             -- 代表商品コード
  updated_at       timestamptz not null default now()
);
create index if not exists cost_product_groups_rep_idx on public.cost_product_groups (lower(rep_code));

alter table public.cost_product_groups enable row level security;
drop policy if exists cost_product_groups_authenticated_all on public.cost_product_groups;
create policy cost_product_groups_authenticated_all
  on public.cost_product_groups for all to authenticated using (true) with check (true);
grant select, insert, update, delete on public.cost_product_groups to authenticated, service_role;

-- =====================================================================
-- ほかのツール（ADcheck / Ycheck など）へ渡すデータ
--   cost_export() を1回呼ぶと、商品ごと・代表商品ごとの在庫数・原価・在庫金額と、合計・店舗別・日々の記録がまとめて返る。
--   読めるのはログイン済み（キーを入れた人）だけ。キーなしでは呼べない。
--   1回の呼び出しで全商品が返るので、1000件ごとに分けて読む必要はない。
--
--   SQL Editor で確かめるとき：
--     select public.cost_export();            -- 全商品（在庫0も含む）
--     select public.cost_export(true);        -- 在庫がある商品・代表商品だけ
--     select public.cost_export(false, 31);   -- 日々の記録を直近31日分だけ付ける
-- =====================================================================
create or replace function public.cost_export(
  p_only_in_stock  boolean default false,   -- true = 在庫がある商品・代表商品だけ
  p_snapshot_days  integer default 400      -- 日々の記録（合計と店舗別）を何日分付けるか。0 = 付けない
)
returns jsonb
language plpgsql
stable
as $$
declare
  v_has_products boolean := to_regclass('public.products') is not null;
  v_only         boolean := coalesce(p_only_in_stock, false);
  v_all          jsonb;   -- 全商品（代表商品の平均は、絞り込みに関係なくここから計算する）
  v_items        jsonb;
  v_groups       jsonb;
  v_totals       jsonb;
  v_by_store     jsonb;
  v_snapshots    jsonb;
  v_reconciled   timestamptz;
begin
  -- 商品ごと。商品名は商品DB（products）があれば付ける
  execute format($q$
    select coalesce(jsonb_agg(jsonb_build_object(
             'code',         i.product_code,
             'code_lc',      i.product_code_lc,
             'rep_code',     coalesce(nullif(btrim(g.rep_code), ''), nullif(btrim(t.ne_rep_code), ''), i.product_code),
             'rep_source',   case when nullif(btrim(g.rep_code), '') is not null then 'manual'
                                  when nullif(btrim(t.ne_rep_code), '') is not null then 'ne'
                                  else 'self' end,
             'name',         %s,
             'store',        coalesce(s.store, '未設定'),
             'qty',          i.qty,
             'value_jpy',    i.value_jpy,
             'avg_cost',     i.avg_unit_cost,
             'latest_cost',  i.latest_unit_cost,
             'needs_review', coalesce(i.needs_review, false)
           ) order by i.product_code_lc), '[]'::jsonb)
      from public.cost_inventory_by_product i
      left join public.cost_product_store s  on s.product_code_lc = i.product_code_lc
      left join public.cost_product_groups g on g.product_code_lc = i.product_code_lc
      left join public.cost_product_tags t   on t.product_code_lc = i.product_code_lc
      %s
  $q$,
    case when v_has_products then 'coalesce(p.product_name, '''')' else '''''' end,
    case when v_has_products then
      'left join (select lower(product_code) as lc, max(product_name) as product_name
                    from public.products group by lower(product_code)) p on p.lc = i.product_code_lc'
    else '' end)
  into v_all;

  select coalesce(jsonb_agg(e order by e->>'code_lc'), '[]'::jsonb)
    into v_items
    from jsonb_array_elements(v_all) e
   where not v_only or (e->>'qty')::numeric > 0;

  -- 代表商品ごと。在庫数・在庫金額は合計、原価は「商品ごとの原価の平均」（在庫数は考えない。原価が空の商品は数えない）
  select coalesce(jsonb_agg(jsonb_build_object(
           'rep_code',      t.rep,
           'product_count', t.n,
           'qty',           t.q,
           'value_jpy',     t.v,
           'avg_cost',      t.a,
           'latest_cost',   t.l,
           'codes',         t.codes
         ) order by t.k), '[]'::jsonb)
    into v_groups
    from (
      select lower(x.rep_code)              as k,
             -- 表示用：同じコードの商品があればその書き方、なければ保存された書き方
             coalesce(max(x.code) filter (where x.code_lc = lower(x.rep_code)), max(x.rep_code)) as rep,
             count(*)                       as n,
             coalesce(sum(x.qty), 0)        as q,
             coalesce(sum(x.value_jpy), 0)  as v,
             round(avg(x.avg_cost), 4)      as a,
             round(avg(x.latest_cost), 4)   as l,
             jsonb_agg(x.code order by x.code_lc) as codes
        from jsonb_to_recordset(v_all) as x(
               code text, code_lc text, rep_code text, qty numeric, value_jpy numeric,
               avg_cost numeric, latest_cost numeric)
       group by lower(x.rep_code)
    ) t
   where not v_only or t.q > 0;

  -- 合計と店舗別（在庫がある商品。画面の上に出ている金額と同じ）
  with inv as (
    select i.qty, i.value_jpy, i.needs_review, coalesce(s.store, '未設定') as store
      from public.cost_inventory_by_product i
      left join public.cost_product_store s on s.product_code_lc = i.product_code_lc
     where i.qty > 0
  )
  select
    jsonb_build_object(
      'value_jpy',          coalesce(sum(value_jpy), 0),
      'qty',                coalesce(sum(qty), 0),
      'product_count',      count(*),
      'needs_review_count', count(*) filter (where needs_review)),
    coalesce((
      select jsonb_object_agg(g.store, jsonb_build_object('value_jpy', g.v, 'qty', g.q, 'product_count', g.n))
        from (select store, sum(value_jpy) as v, sum(qty) as q, count(*) as n from inv group by store) g
    ), '{}'::jsonb)
  into v_totals, v_by_store
  from inv;

  -- 日々の記録（新しい順）。商品ごとの内訳は重いので付けない
  select coalesce(jsonb_agg(jsonb_build_object(
           'date',          s.snapshot_date,
           'taken_at',      s.taken_at,
           'value_jpy',     s.total_value_jpy,
           'qty',           s.total_qty,
           'product_count', s.product_count,
           'by_store',      (select coalesce(jsonb_object_agg(e.key, jsonb_build_object(
                                      'value_jpy',     (e.value->>'v')::numeric,
                                      'qty',           (e.value->>'q')::numeric,
                                      'product_count', (e.value->>'n')::numeric)), '{}'::jsonb)
                               from jsonb_each(s.by_store) e)
         ) order by s.snapshot_date desc), '[]'::jsonb)
    into v_snapshots
    from public.cost_inventory_snapshots s
   where coalesce(p_snapshot_days, 0) > 0
     and s.snapshot_date > (now() at time zone 'Asia/Tokyo')::date - p_snapshot_days;

  -- 最後にNEの在庫数と照合した日時（在庫数がいつ時点のものか）
  select max(logged_at) into v_reconciled from public.cost_stock_log;

  return jsonb_build_object(
    'schema',             1,
    'generated_at',       now(),
    'last_reconciled_at', v_reconciled,
    'totals',             v_totals,
    'by_store',           v_by_store,
    'items',              v_items,
    'groups',             v_groups,
    'snapshots',          v_snapshots
  );
end;
$$;

-- キーを入れた人だけが呼べる（もとのテーブルもログインなしでは読めない）
revoke all on function public.cost_export(boolean, integer) from public;
revoke all on function public.cost_export(boolean, integer) from anon;
grant execute on function public.cost_export(boolean, integer) to authenticated, service_role;

-- 追加したテーブル・関数を API からすぐ使えるようにする
notify pgrst, 'reload schema';

-- Seller Ops core schema v0.1 (DRAFT, not applied). Target: new project tsu-resale-ops.
-- Multi-tenant: every row carries seller_id. Money in integer cents. Additive only.
create extension if not exists pgcrypto;

create table sellers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  tsu_bridge_key text,                 -- link back to tsu-bridge (nullable, Tier 1 clients have none)
  tsu_account_ref text,                -- HQ-v2 Account id, informational only
  plan text not null default 'trial' check (plan in ('trial','starter','pro','command_center')),
  currency text not null default 'USD',
  created_at timestamptz not null default now()
);
create table seller_members (
  seller_id uuid not null references sellers on delete cascade,
  user_id uuid not null,               -- auth.users.id
  role text not null default 'owner' check (role in ('owner','collaborator','accountant')),
  primary key (seller_id, user_id)
);
create or replace function is_member(sid uuid, write boolean default false) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from seller_members m
    where m.seller_id = sid and m.user_id = auth.uid()
      and (not write or m.role in ('owner','collaborator')));
$$;

create table platform_accounts (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  platform text not null check (platform in ('whatnot','tiktok_shop','ebay','etsy','depop','vinted','poshmark','mercari','facebook','in_person','other')),
  handle text, status text not null default 'active' check (status in ('active','paused','needs_reauth')),
  sync_mode text not null default 'manual' check (sync_mode in ('manual','csv','api','bridge')),
  last_sync_at timestamptz, created_at timestamptz not null default now(),
  unique (seller_id, platform, handle)
);
create table vendors (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  name text not null, contact text, notes text, created_at timestamptz not null default now()
);
create table purchases (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  vendor_id uuid references vendors, purchased_at date not null default current_date,
  total_cents bigint not null default 0, shipping_cents bigint not null default 0, notes text
);
create table items (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  sku text not null, title text not null, category text, condition text,
  qty int not null default 1 check (qty >= 0),
  cost_cents bigint not null default 0,            -- per-unit cost (COGS)
  purchase_id uuid references purchases, vendor_id uuid references vendors,
  status text not null default 'in_stock' check (status in ('in_stock','listed','sold','reserved','returned','written_off')),
  location text, image_url text, created_at timestamptz not null default now(),
  unique (seller_id, sku)
);
create table listings (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  item_id uuid not null references items on delete cascade,
  platform_account_id uuid not null references platform_accounts,
  status text not null default 'draft' check (status in ('draft','live','paused','sold','ended')),
  price_cents bigint, external_id text, url text, listed_at timestamptz
);
create table buyers (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  platform text not null, handle text not null, display_name text, notes text,
  first_order_at timestamptz, created_at timestamptz not null default now(),
  unique (seller_id, platform, handle)
);
create table orders (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  platform_account_id uuid references platform_accounts,
  external_order_id text, buyer_id uuid references buyers,
  source text not null default 'manual' check (source in ('manual','csv','api','bridge')),
  show_ref text,                                    -- live show / break id when it came from a stream
  status text not null default 'paid' check (status in ('pending','paid','shipped','delivered','returned','refunded','cancelled')),
  gross_cents bigint not null default 0, fees_cents bigint not null default 0,
  shipping_charged_cents bigint not null default 0, shipping_cost_cents bigint not null default 0,
  refund_cents bigint not null default 0,
  ordered_at timestamptz not null default now(), raw jsonb,
  unique (seller_id, platform_account_id, external_order_id)
);
create table order_lines (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  order_id uuid not null references orders on delete cascade,
  item_id uuid references items, description text,
  qty int not null default 1, price_cents bigint not null default 0, cost_cents bigint not null default 0
);
create table shipments (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  order_id uuid not null references orders on delete cascade,
  carrier text, tracking text, label_cost_cents bigint default 0,
  status text default 'pending', shipped_at timestamptz
);
create table expenses (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  spent_at date not null default current_date, category text not null,
  amount_cents bigint not null, vendor_id uuid references vendors, order_id uuid references orders,
  receipt_url text, notes text
);
create table payouts (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers on delete cascade,
  platform_account_id uuid references platform_accounts,
  amount_cents bigint not null, paid_at timestamptz, external_id text, status text default 'paid'
);

create view v_order_profit with (security_invoker = true) as
select o.id order_id, o.seller_id, o.ordered_at, o.platform_account_id, o.buyer_id,
  o.gross_cents, o.fees_cents, o.shipping_cost_cents, o.refund_cents,
  coalesce(sum(l.cost_cents * l.qty),0) cogs_cents,
  o.gross_cents - o.fees_cents - o.shipping_cost_cents - o.refund_cents - coalesce(sum(l.cost_cents * l.qty),0) profit_cents
from orders o left join order_lines l on l.order_id = o.id
group by o.id;

-- RLS: read for any member, write for owner/collaborator
do $$ declare t text; begin
  foreach t in array array['platform_accounts','vendors','purchases','items','listings','buyers','orders','order_lines','shipments','expenses','payouts'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy %I on %I for select using (is_member(seller_id))', t||'_r', t);
    execute format('create policy %I on %I for all using (is_member(seller_id, true)) with check (is_member(seller_id, true))', t||'_w', t);
  end loop;
end $$;
alter table sellers enable row level security;
alter table seller_members enable row level security;
create policy sellers_r on sellers for select using (is_member(id));
create policy members_r on seller_members for select using (user_id = auth.uid());
create index on orders (seller_id, ordered_at desc);
create index on items (seller_id, status);
create index on listings (item_id);

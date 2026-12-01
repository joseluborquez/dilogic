-- Controles de facturacion (Hugo, 01-12-2026: «esto no puede fallar»).

-- 1. Cada guia puede estar en UNA sola factura de la app. La fila se crea al
--    tomar la factura para emitir y se borra solo si Relbase la rechaza o si al
--    revisarla resulta que no se emitio. La llave primaria lo garantiza aunque
--    dos pestanas o dos reportes intenten facturar la misma guia a la vez.
create table if not exists public.facturas_guias (
  empresa text not null,
  folio integer not null,
  factura_id uuid not null references public.facturas (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (empresa, folio)
);
create index if not exists idx_facturas_guias_factura on public.facturas_guias (factura_id);
alter table public.facturas_guias enable row level security;

-- 2. Verificacion posterior: la factura se relee en Relbase y se compara con lo
--    que se mando. diferencias = null y verificada_en con fecha: todo calza.
alter table public.facturas
  add column if not exists verificada_en timestamptz,
  add column if not exists diferencias text,
  add column if not exists sii_estado text,
  -- Id de la factura mas nueva de Relbase revisada al preparar: antes de emitir
  -- se revisan las facturas creadas despues (por ejemplo, a mano en Relbase).
  add column if not exists revisado_hasta_dte bigint;

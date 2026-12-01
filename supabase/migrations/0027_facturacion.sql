-- Facturacion desde un reporte guardado (Hugo, 01-12-2026): al descargar el
-- Excel de /reportes queda guardada la lista exacta de guias, y desde ese
-- reporte un administrador emite una factura (tipo 33) por centro, con cada
-- guia como referencia (52). Empieza por Yadran; otra empresa se activa
-- agregando su fila en facturacion_empresas, sin cambiar codigo.

-- 1. Detalle de guias del reporte: [{dteId, folio, fecha, centro, neto}].
--    Los reportes anteriores quedan sin detalle y no se pueden facturar.
alter table public.reportes_descargados add column if not exists detalle jsonb;

-- 2. Datos fijos de la factura por empresa, copiados de las facturas que Hugo
--    emite a mano (Yadran: folios 2586-2593, 30-11-2026).
create table if not exists public.facturacion_empresas (
  empresa text primary key, -- CERQ / MTX / YDR (como en reportes)
  customer_id bigint not null, -- cliente en Relbase
  product_id bigint not null, -- linea unica de la factura
  type_payment_id integer not null,
  seller_id integer,
  ware_house_id integer not null,
  dias_vencimiento integer not null default 30,
  -- Tope de referencias por factura: un centro con mas guias va en varias facturas.
  max_referencias integer not null default 15 check (max_referencias between 1 and 40),
  -- {CENTRO} y {PERIODO} se reemplazan; el texto va en la descripcion de la linea y en el comentario.
  glosa text not null,
  -- Nombre del centro en la factura cuando difiere del del reporte: {"BASE I": "MELCHOR 723 (BASE)"}.
  nombres_centro jsonb not null default '{}'::jsonb,
  activo boolean not null default true,
  updated_at timestamptz not null default now()
);

alter table public.facturacion_empresas enable row level security;

insert into public.facturacion_empresas
  (empresa, customer_id, product_id, type_payment_id, seller_id, ware_house_id, dias_vencimiento, max_referencias, glosa, nombres_centro)
values
  ('YDR', 11344997, 5447529, 13007, 18492, 2793, 30, 15,
   'APROVISIONAMIENTO VIVERES CENTRO {CENTRO} {PERIODO}',
   '{"BASE I": "MELCHOR 723 (BASE)"}'::jsonb)
on conflict (empresa) do nothing;

-- 3. Facturas emitidas (o por emitir) desde un reporte. Una fila por factura;
--    se emiten de a una y el folio se anota apenas sale.
create table if not exists public.facturas (
  id uuid primary key default gen_random_uuid(),
  reporte_id uuid not null references public.reportes_descargados (id),
  empresa text not null,
  centro text not null, -- como en el reporte
  parte integer not null default 1, -- 2, 3... si el centro supera el tope de referencias
  nombre_factura text not null, -- centro como va escrito en la factura
  glosa text not null,
  guias jsonb not null, -- [{dteId, folio, fecha, neto}]
  monto_neto numeric not null,
  fecha_emision date not null,
  fecha_vencimiento date not null,
  -- pendiente -> emitiendo -> emitida | error (Relbase la rechazo: no se emitio)
  --                         | incierta (sin respuesta clara: revisar en Relbase antes de nada)
  estado text not null default 'pendiente'
    check (estado in ('pendiente', 'emitiendo', 'emitida', 'error', 'incierta')),
  dte_id bigint,
  folio integer,
  mensaje_error text,
  payload jsonb,
  tomada_en timestamptz, -- cuando paso a «emitiendo» (una colgada se revisa recien pasados unos minutos)
  usuario_id uuid references auth.users (id),
  usuario text,
  emitida_en timestamptz,
  created_at timestamptz not null default now(),
  unique (reporte_id, centro, parte)
);

create index if not exists idx_facturas_reporte on public.facturas (reporte_id);
create index if not exists idx_facturas_empresa on public.facturas (empresa, created_at desc);

alter table public.facturas enable row level security;

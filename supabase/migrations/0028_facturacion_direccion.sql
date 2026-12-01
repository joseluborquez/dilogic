-- Ciudad y comuna fijas de la factura (01-12-2026). La ficha de Yadran en Relbase
-- trae ciudad 143 (Quellon) con comuna 306, que pertenece a otra ciudad; las
-- facturas que Hugo emite a mano usan 143 + 1621 (Chiloe). Si estan vacias se
-- usan las de la ficha del cliente. Aplicada el 01-12-2026.
alter table public.facturacion_empresas
  add column if not exists city_id integer,
  add column if not exists commune_id integer;
update public.facturacion_empresas set city_id = 143, commune_id = 1621 where empresa = 'YDR';

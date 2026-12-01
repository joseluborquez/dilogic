import "server-only";

import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { traerTodasLasFilas } from "@/lib/supabase/paginar";
import { listarFacturasPagina, obtenerCliente, obtenerDte } from "@/lib/relbase/client";
import { REFERENCIA_GUIA_DESPACHO, type RelbaseDteReferencia, type RelbaseDteResumen } from "@/lib/relbase/types";
import { recorrerGuiasDesde } from "@/lib/ventas/recorrer";
import { esBins, hoyChile } from "@/lib/ventas/indicadores";
import { guiasDeEmpresa, type EmpresaReporte } from "@/lib/reportes/datos";
import { dividirEnLotes } from "@/lib/util/lotes";
import { pesos } from "@/lib/util/formato";
import { sumarDias } from "./armar";
import type { Factura, FacturacionEmpresa, GuiaDeReporte, ReporteDescargado } from "@/lib/supabase/types";

/**
 * Controles de facturacion (Hugo, 01-12-2026: «esto no puede fallar»). Todo
 * es solo lectura en Relbase. Antes de emitir se compara el reporte guardado
 * con Relbase guia por guia; justo antes de cada factura se buscan facturas
 * nuevas que tomen sus guias; despues de emitir se relee la factura y se
 * compara con lo enviado.
 */

/** Estados en que una factura ya cuenta como hecha (o puede estarlo): sus guias no se vuelven a facturar. */
export const TOMADAS = new Set(["emitida", "emitiendo", "incierta"]);

/** Dias antes del periodo en que se buscan guias que nunca se facturaron. */
const DIAS_SIN_FACTURAR = 45;

export interface Control {
  titulo: string;
  /** ok: calza. aviso: se puede emitir, pero hay que saberlo. bloquea: no se puede emitir. */
  estado: "ok" | "aviso" | "bloquea";
  detalle: string[];
}

/** Por que una guia del reporte no entra en las facturas. */
export interface GuiaExcluida {
  folio: number;
  centro: string;
  neto: number;
  motivo: string;
}

export interface Revision {
  facturables: GuiaDeReporte[];
  excluidas: GuiaExcluida[];
  controles: Control[];
  bloqueado: boolean;
  /** Id de la factura mas nueva vista en Relbase: lo posterior se revisa antes de cada emision. */
  ultimaFacturaRelbase: number;
}

const esReferenciaAGuia = (r: RelbaseDteReferencia) =>
  r.tpo_doc_ref_id === REFERENCIA_GUIA_DESPACHO || String(r.code_ref ?? "") === "52";

/** dd-mm-yyyy o yyyy-mm-dd(...) -> yyyy-mm-dd. */
const aISO = (fecha: string | null | undefined) => {
  const t = String(fecha ?? "").slice(0, 10);
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(t);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : t;
};
const fechaCorta = (iso: string) => iso.split("-").reverse().join("-");

/** Folios de guia referenciados en una factura de Relbase. */
function foliosDeFactura(detalle: Record<string, unknown>): { folio: number; fecha: string }[] {
  return ((detalle.references as RelbaseDteReferencia[] | undefined) ?? [])
    .filter(esReferenciaAGuia)
    .map((r) => ({ folio: Number(r.folio_ref), fecha: aISO(r.date_ref) }))
    .filter((r) => Number.isInteger(r.folio));
}

/**
 * Facturas vigentes del cliente en Relbase desde `desde`, con las guias que
 * referencia cada una. Se listan de la mas nueva a la mas antigua y se corta
 * al pasar `desde`: una factura no puede referenciar guias posteriores a su fecha.
 */
interface FacturaAnterior {
  folio: number;
  neto: number;
  /** Folios de guia referenciados, con repeticiones si las hay. */
  refs: number[];
}

async function facturasDelCliente(
  customerId: number,
  desde: string
): Promise<{ porGuia: Map<number, number[]>; ultimoId: number; facturas: FacturaAnterior[] }> {
  const delCliente: RelbaseDteResumen[] = [];
  let ultimoId = 0;
  for (let page = 1; page <= 60; page++) {
    const { facturas, totalPaginas } = await listarFacturasPagina(page);
    for (const f of facturas) {
      ultimoId = Math.max(ultimoId, f.id);
      if (f.customer_id === customerId && f.sii_status !== "cancel" && f.start_date >= desde) delCliente.push(f);
    }
    if (facturas.length === 0 || page >= totalPaginas || facturas.some((f) => f.start_date < desde)) break;
  }
  const porGuia = new Map<number, number[]>();
  const facturas: FacturaAnterior[] = [];
  for (const f of delCliente) {
    const refs = foliosDeFactura(await obtenerDte(f.id));
    if (refs.length) facturas.push({ folio: Number(f.folio), neto: Math.round(Number(f.amount_neto)), refs: refs.map((r) => r.folio) });
    for (const r of refs) {
      const lista = porGuia.get(r.folio) ?? [];
      if (!lista.includes(Number(f.folio))) lista.push(Number(f.folio));
      porGuia.set(r.folio, lista);
    }
  }
  return { porGuia, ultimoId, facturas };
}

/** dte_id de las guias que llevan un producto de transporte de bins (O-TB-). */
async function guiasDeBins(dteIds: number[]): Promise<Set<number>> {
  const supabase = getSupabaseServiceClient();
  const bins = new Set<number>();
  const conLineas = new Set<number>();
  for (const ids of dividirEnLotes(dteIds, 300)) {
    const { data, error } = await supabase.from("ventas_lineas").select("dte_id, codigo").in("dte_id", ids);
    if (error) throw new Error(`No se pudieron leer las líneas: ${error.message}`);
    for (const l of data ?? []) {
      conLineas.add(Number(l.dte_id));
      if ((l.codigo ?? "").toUpperCase().startsWith("O-TB-")) bins.add(Number(l.dte_id));
    }
  }
  // Las que todavia no tienen lineas sincronizadas se leen en Relbase.
  for (const id of dteIds.filter((i) => !conLineas.has(i))) {
    const d = await obtenerDte(id);
    if ((d.products ?? []).some((p) => (p.code ?? "").toUpperCase().startsWith("O-TB-"))) bins.add(id);
  }
  return bins;
}

/**
 * Revision completa de un reporte antes de facturar. `previas` son las
 * facturas de este reporte (ya verificadas con verificarEmitidas).
 */
export async function revisarParaFacturar(
  reporte: ReporteDescargado,
  config: FacturacionEmpresa,
  previas: Factura[]
): Promise<Revision> {
  const supabase = getSupabaseServiceClient();
  const detalle = reporte.detalle ?? [];
  const controles: Control[] = [];
  const hoy = hoyChile();

  const tomadas = previas.filter((f) => TOMADAS.has(f.estado));
  const enEsteReporte = new Map<number, Factura>();
  for (const f of tomadas) for (const g of f.guias) enEsteReporte.set(g.folio, f);

  // 1. El reporte no repite guias.
  const vistos = new Set<number>();
  const repetidas = new Set<number>();
  for (const g of detalle) (vistos.has(g.folio) ? repetidas : vistos).add(g.folio);
  controles.push({
    titulo: "Cada guía está una sola vez en el reporte",
    estado: repetidas.size ? "bloquea" : "ok",
    detalle: [...repetidas].map((f) => `Nº ${f} aparece repetida`),
  });

  // 2. Cada guia del reporte sigue igual en Relbase (lectura directa, no la copia de ventas).
  const enRelbase = (await recorrerGuiasDesde(reporte.desde)).filter(
    (g) => g.customer_id === config.customer_id && g.start_date <= reporte.hasta
  );
  const porDte = new Map(enRelbase.map((g) => [g.id, g]));
  const distintas: string[] = [];
  const anuladas = new Set<number>();
  for (const g of detalle) {
    const r = porDte.get(g.dteId);
    if (!r) {
      distintas.push(`Nº ${g.folio}: no aparece en Relbase como guía de este cliente entre ${fechaCorta(reporte.desde)} y ${fechaCorta(reporte.hasta)}`);
      continue;
    }
    if (r.sii_status === "cancel") {
      anuladas.add(g.folio);
      continue;
    }
    if (Number(r.folio) !== g.folio) distintas.push(`Nº ${g.folio}: en Relbase tiene folio ${r.folio}`);
    if (r.start_date !== g.fecha) distintas.push(`Nº ${g.folio}: fecha ${fechaCorta(g.fecha)} en el reporte, ${fechaCorta(r.start_date)} en Relbase`);
    const neto = Math.round(Number(r.amount_neto));
    if (neto !== g.neto) distintas.push(`Nº ${g.folio}: neto ${pesos(g.neto)} en el reporte, ${pesos(neto)} en Relbase`);
  }
  controles.push({
    titulo: "Las guías del reporte son iguales en Relbase (fecha y neto)",
    estado: distintas.length ? "bloquea" : "ok",
    detalle: distintas.length ? [...distintas, "Vuelve a generar el reporte con «Facturar este período»."] : [],
  });

  // 3. No hay guias del periodo fuera del reporte (emitidas o corregidas despues).
  const enReporte = new Set(detalle.map((g) => g.dteId));
  const candidatas = enRelbase.filter((g) => g.sii_status !== "cancel" && !enReporte.has(g.id) && !esBins(g.contact));
  const bins = await guiasDeBins(candidatas.map((g) => g.id));
  const fuera = candidatas.filter((g) => !bins.has(g.id));
  controles.push({
    titulo: "Todas las guías del período están en el reporte",
    estado: fuera.length ? "bloquea" : "ok",
    detalle: fuera.length
      ? [
          ...fuera
            .sort((a, b) => Number(a.folio) - Number(b.folio))
            .map((g) => `Nº ${g.folio} · ${fechaCorta(g.start_date)} · ${g.contact ?? "sin contacto"} · ${pesos(Math.round(Number(g.amount_neto)))}`),
          "Vuelve a generar el reporte con «Facturar este período».",
        ]
      : [],
  });

  // 4. El centro de cada guia es el mismo que hoy calcula el reporte.
  const actual = await guiasDeEmpresa(reporte.empresa as EmpresaReporte, reporte.desde, reporte.hasta);
  const centroActual = new Map(actual.guias.map((g) => [g.folio, g.centro]));
  const cambiosCentro = detalle
    .filter((g) => !anuladas.has(g.folio) && centroActual.has(g.folio) && centroActual.get(g.folio) !== g.centro)
    .map((g) => `Nº ${g.folio}: ${g.centro} en el reporte, ${centroActual.get(g.folio)} hoy`);
  const sinHoy = actual.sinHoy && reporte.hasta >= hoy;
  controles.push({
    titulo: "Cada guía va al mismo centro que en el reporte",
    estado: cambiosCentro.length || sinHoy ? "bloquea" : "ok",
    detalle: [
      ...(sinHoy ? ["No se pudieron leer en Relbase las guías de hoy. Recarga en unos minutos."] : []),
      ...cambiosCentro,
      ...(cambiosCentro.length ? ["Vuelve a generar el reporte con «Facturar este período»."] : []),
    ],
  });

  // 5. Facturas de Relbase (a mano o de la app) y de la app con estas guias.
  const desdeFacturas = sumarDias(reporte.desde, -DIAS_SIN_FACTURAR);
  const { porGuia, ultimoId, facturas: anterioresRelbase } = await facturasDelCliente(config.customer_id, desdeFacturas);
  const { data: deOtros, error: errOtros } = await supabase
    .from("facturas")
    .select("guias, folio, reporte_id")
    .eq("empresa", reporte.empresa)
    .neq("reporte_id", reporte.id)
    .in("estado", ["emitida", "emitiendo", "incierta"]);
  if (errOtros) throw new Error(`No se pudieron leer las facturas de la app: ${errOtros.message}`);
  const enApp = new Map<number, string>();
  for (const f of deOtros ?? []) {
    for (const g of f.guias) enApp.set(g.folio, f.folio ? `la factura Nº ${f.folio}` : "una factura de otro reporte que está por revisar");
  }

  // 6. Ninguna guia en dos facturas vigentes.
  const dobles = [...porGuia].filter(([, facturas]) => facturas.length > 1);
  controles.push({
    titulo: "Ninguna guía está en dos facturas",
    estado: dobles.length ? "bloquea" : "ok",
    detalle: dobles.length
      ? [...dobles.map(([folio, f]) => `Guía Nº ${folio} está en las facturas ${f.map((x) => `Nº ${x}`).join(" y ")}`), "Hay que anular una con nota de crédito en Relbase."]
      : [],
  });

  // 7. Separar facturables y excluidas.
  const facturables: GuiaDeReporte[] = [];
  const excluidas: GuiaExcluida[] = [];
  const anuladasFacturadas: string[] = [];
  for (const g of detalle) {
    const propia = enEsteReporte.get(g.folio);
    if (propia) {
      if (anuladas.has(g.folio)) anuladasFacturadas.push(`Nº ${g.folio} se anuló y está en la factura Nº ${propia.folio ?? "por revisar"}`);
      continue;
    }
    const enFacturas = porGuia.get(g.folio);
    const motivo = anuladas.has(g.folio)
      ? "anulada en Relbase"
      : enFacturas
        ? `ya está en la factura Nº ${enFacturas.join(" y ")}`
        : enApp.has(g.folio)
          ? `ya está en ${enApp.get(g.folio)}`
          : null;
    if (motivo) excluidas.push({ folio: g.folio, centro: g.centro, neto: g.neto, motivo });
    else facturables.push(g);
  }
  if (anuladasFacturadas.length) {
    controles.push({
      titulo: "Las guías ya facturadas siguen vigentes",
      estado: "aviso",
      detalle: [...anuladasFacturadas, "Esa factura necesita nota de crédito en Relbase."],
    });
  }

  // 8. Todas las guias a facturar tienen centro.
  const sinCentro = facturables.filter((g) => !g.centro.trim() || g.centro === "SIN CENTRO");
  controles.push({
    titulo: "Todas las guías tienen centro",
    estado: sinCentro.length ? "bloquea" : "ok",
    detalle: sinCentro.map((g) => `Nº ${g.folio} (${fechaCorta(g.fecha)}) no tiene contacto en Relbase`),
  });

  // 9. Cuadratura: reporte = por facturar + fuera + ya facturado en este reporte.
  const suma = (l: { neto: number }[]) => l.reduce((s, g) => s + g.neto, 0);
  const yaFacturado = detalle.filter((g) => enEsteReporte.has(g.folio));
  const descuadres: string[] = [];
  if (facturables.length + excluidas.length + yaFacturado.length !== detalle.length) descuadres.push("El número de guías no cuadra.");
  if (suma(facturables) + suma(excluidas) + suma(yaFacturado) !== suma(detalle)) descuadres.push("Los montos no cuadran.");
  if (suma(detalle) !== Math.round(Number(reporte.monto_neto))) descuadres.push(`El reporte dice ${pesos(Number(reporte.monto_neto))} y sus guías suman ${pesos(suma(detalle))}.`);
  for (const f of tomadas) {
    if (suma(f.guias) !== Math.round(Number(f.monto_neto))) descuadres.push(`La factura de ${f.nombre_factura} no suma lo de sus guías.`);
    const fueraDelReporte = f.guias.filter((g) => !vistos.has(g.folio));
    if (fueraDelReporte.length) descuadres.push(`La factura de ${f.nombre_factura} tiene guías que no están en el reporte.`);
  }
  controles.push({
    titulo: `Cuadra: ${pesos(suma(detalle))} = ${pesos(suma(facturables))} por facturar + ${pesos(suma(excluidas))} fuera + ${pesos(suma(yaFacturado))} ya facturado`,
    estado: descuadres.length ? "bloquea" : "ok",
    detalle: descuadres,
  });

  // 10. Datos del cliente en Relbase.
  const cliente = await obtenerCliente(config.customer_id);
  const faltan = !cliente
    ? ["Relbase no encontró el cliente."]
    : [
        ...(!cliente.rut ? ["Falta el RUT del cliente en Relbase."] : []),
        ...(!cliente.address ? ["Falta la dirección del cliente en Relbase."] : []),
        ...(!(config.city_id ?? cliente.city_id) || !(config.commune_id ?? cliente.commune_id) ? ["Falta la ciudad o comuna."] : []),
      ];
  controles.push({ titulo: `Datos del cliente${cliente ? ` (${cliente.name}, ${cliente.rut})` : ""}`, estado: faltan.length ? "bloquea" : "ok", detalle: faltan });

  // 11. Facturas ya emitidas de este reporte: releidas en Relbase.
  const problemas = tomadas.flatMap((f) => {
    const n = `Nº ${f.folio ?? "?"} (${f.nombre_factura})`;
    if (f.estado !== "emitida") return [`${f.nombre_factura}: por revisar en Relbase`];
    if (f.diferencias) return [`${n}: ${f.diferencias}`];
    if (siiRechazada(f.sii_estado)) return [`${n}: el SII la rechazó (${f.sii_estado})`];
    if (!f.verificada_en) return [`${n}: todavía no se pudo releer en Relbase`];
    return [];
  });
  if (tomadas.length) {
    controles.push({ titulo: "Las facturas ya emitidas calzan con Relbase", estado: problemas.length ? "bloquea" : "ok", detalle: problemas });
  }

  // 12. Facturas anteriores (a mano o de la app): su neto debe ser la suma de las guias que referencian.
  const foliosRef = [...new Set(anterioresRelbase.flatMap((f) => f.refs))];
  const netoGuia = new Map<number, number>();
  for (const lote of dividirEnLotes(foliosRef, 300)) {
    const { data, error } = await supabase
      .from("ventas_guias")
      .select("folio, monto_neto")
      .eq("customer_id", config.customer_id)
      .in("folio", lote);
    if (error) throw new Error(`No se pudieron leer las guías: ${error.message}`);
    for (const g of data ?? []) netoGuia.set(Number(g.folio), Math.round(Number(g.monto_neto)));
  }
  /** Neto de la factura que no explican sus guias referenciadas (positivo: cobra de mas o le falta una referencia). */
  const sobrante = new Map<number, number>();
  const malasAnteriores: string[] = [];
  for (const f of anterioresRelbase.sort((a, b) => a.folio - b.folio)) {
    const unicas = [...new Set(f.refs)];
    const problemas: string[] = [];
    const repetidasF = unicas.filter((x) => f.refs.filter((y) => y === x).length > 1);
    if (repetidasF.length) problemas.push(`repite la guía ${repetidasF.join(", ")}`);
    const desconocidas = unicas.filter((x) => !netoGuia.has(x));
    if (desconocidas.length) problemas.push(`referencia guías que no son de este cliente: ${desconocidas.join(", ")}`);
    else {
      const diferencia = f.neto - unicas.reduce((s2, x) => s2 + (netoGuia.get(x) ?? 0), 0);
      if (diferencia !== 0) {
        sobrante.set(f.folio, diferencia);
        problemas.push(`su neto es ${pesos(Math.abs(diferencia))} ${diferencia > 0 ? "mayor" : "menor"} que la suma de sus guías`);
      }
    }
    if (problemas.length) malasAnteriores.push(`Factura Nº ${f.folio}: ${problemas.join("; ")}`);
  }

  // 13. Guias anteriores al periodo que nunca se referenciaron (para no perderlas).
  const anteriores = await traerTodasLasFilas((d, h) =>
    supabase
      .from("ventas_guias")
      .select("dte_id, folio, fecha, contacto, monto_neto")
      .eq("customer_id", config.customer_id)
      .eq("anulada", false)
      .gte("fecha", desdeFacturas)
      .lt("fecha", reporte.desde)
      .order("dte_id")
      .range(d, h)
  );
  const anterioresCandidatas = anteriores.filter((g) => !esBins(g.contacto) && !porGuia.has(Number(g.folio)) && !enApp.has(Number(g.folio)));
  const binsAnteriores = await guiasDeBins(anterioresCandidatas.map((g) => Number(g.dte_id)));
  const sinFacturar = anterioresCandidatas.filter((g) => !binsAnteriores.has(Number(g.dte_id)));
  controles.push({
    titulo: `Las guías de los ${DIAS_SIN_FACTURAR} días anteriores están en alguna factura`,
    estado: sinFacturar.length ? "aviso" : "ok",
    detalle: sinFacturar
      .sort((a, b) => Number(a.folio) - Number(b.folio))
      .map((g) => {
        const neto = Math.round(Number(g.monto_neto));
        // Una factura cuyo neto excede sus guias justo en lo de esta guia: la cobro sin referenciarla.
        const exacta = [...sobrante].find(([, dif]) => dif === neto)?.[0];
        const holgada = [...sobrante].find(([, dif]) => dif > neto);
        const nota = exacta
          ? ` — parece cobrada en la factura Nº ${exacta} sin ir en sus referencias`
          : holgada
            ? ` — quizás cobrada en la factura Nº ${holgada[0]} (cobra ${pesos(holgada[1])} sin guía)`
            : " — no aparece cobrada";
        return `Nº ${g.folio} · ${fechaCorta(String(g.fecha))} · ${g.contacto ?? "sin contacto"} · ${pesos(neto)}${nota}`;
      }),
  });
  controles.push({
    titulo: "Las facturas anteriores calzan con sus guías",
    estado: malasAnteriores.length ? "aviso" : "ok",
    detalle: malasAnteriores,
  });

  // 14. Periodo que llega a hoy: lo que se emita despues no entra.
  if (reporte.hasta >= hoy) {
    controles.push({
      titulo: "El período llega hasta hoy",
      estado: "aviso",
      detalle: ["Las guías que se hagan hoy después de facturar no quedarán en estas facturas. Inclúyelas en el próximo período."],
    });
  }

  return { facturables, excluidas, controles, bloqueado: controles.some((c) => c.estado === "bloquea"), ultimaFacturaRelbase: ultimoId };
}

export const siiRechazada = (estado: string | null | undefined) => /reject|rechaz|repar/i.test(estado ?? "");

/**
 * Relee en Relbase una factura emitida y la compara con lo que se mando:
 * tipo, cliente, folio, fecha, neto, producto y guias referenciadas (con sus
 * fechas). Guarda el resultado en la fila. Solo lectura en Relbase.
 */
export async function verificarFactura(f: Factura, config: FacturacionEmpresa): Promise<{ diferencias: string[]; sii: string | null }> {
  if (!f.dte_id) return { diferencias: ["no tiene id de Relbase"], sii: null };
  const d = (await obtenerDte(f.dte_id)) as Record<string, unknown> & { products?: { product_id: number; price: number; quantity: number }[] };
  const dif: string[] = [];
  if (Number(d.type_document) !== 33) dif.push(`no es factura (tipo ${String(d.type_document)})`);
  if (Number(d.customer_id) !== config.customer_id) dif.push("quedó a otro cliente");
  if (f.folio != null && Number(d.folio) !== f.folio) dif.push(`folio ${String(d.folio)} en Relbase`);
  const neto = Math.round(Number(f.monto_neto));
  if (Math.round(Number(d.amount_neto)) !== neto) dif.push(`neto ${pesos(Number(d.amount_neto))} en Relbase, ${pesos(neto)} en sus guías`);
  if (aISO(String(d.start_date)) !== f.fecha_emision) dif.push(`fecha ${fechaCorta(aISO(String(d.start_date)))} en Relbase`);
  if (d.sii_status === "cancel") dif.push("está anulada");
  const productos = d.products ?? [];
  if (productos.length !== 1 || Number(productos[0].product_id) !== config.product_id) dif.push("las líneas de producto no son las esperadas");

  const refs = foliosDeFactura(d);
  const esperadas = new Map(f.guias.map((g) => [g.folio, g.fecha]));
  const enFactura = new Map(refs.map((r) => [r.folio, r.fecha]));
  const faltan = [...esperadas.keys()].filter((x) => !enFactura.has(x));
  const sobran = [...enFactura.keys()].filter((x) => !esperadas.has(x));
  const otraFecha = [...esperadas].filter(([folio, fecha]) => enFactura.has(folio) && enFactura.get(folio) !== fecha).map(([folio]) => folio);
  if (refs.length !== enFactura.size) dif.push("repite una guía en las referencias");
  if (faltan.length) dif.push(`le faltan las guías ${faltan.join(", ")}`);
  if (sobran.length) dif.push(`tiene guías que no corresponden: ${sobran.join(", ")}`);
  if (otraFecha.length) dif.push(`fecha de referencia distinta en las guías ${otraFecha.join(", ")}`);

  const sii = String(d.sii_status_name ?? d.sii_status ?? "") || null;
  await getSupabaseServiceClient()
    .from("facturas")
    .update({ verificada_en: new Date().toISOString(), diferencias: dif.length ? dif.join("; ") : null, sii_estado: sii })
    .eq("id", f.id);
  return { diferencias: dif, sii };
}

/** Relee las facturas emitidas del reporte (para ver el estado SII y calzar con Relbase). Un error deja la fila sin verificar. */
export async function verificarEmitidas(previas: Factura[], config: FacturacionEmpresa): Promise<void> {
  for (const f of previas.filter((x) => x.estado === "emitida")) {
    try {
      await verificarFactura(f, config);
    } catch (err) {
      console.error("Facturación: no se pudo releer la factura", f.folio, err);
    }
  }
}

/**
 * Justo antes de emitir: facturas creadas en Relbase despues de preparar
 * (a mano, desde otra app o desde esta) que ya referencien alguna de estas
 * guias. `conocidas` son ids de facturas de la app ya verificadas.
 */
export async function conflictosRecientes(
  customerId: number,
  desdeId: number,
  folios: number[],
  conocidas: Set<number>
): Promise<string[]> {
  const buscados = new Set(folios);
  const conflictos: string[] = [];
  for (let page = 1; page <= 10; page++) {
    const { facturas, totalPaginas } = await listarFacturasPagina(page);
    for (const f of facturas) {
      if (f.id <= desdeId || f.customer_id !== customerId || f.sii_status === "cancel" || conocidas.has(f.id)) continue;
      for (const r of foliosDeFactura(await obtenerDte(f.id))) {
        if (buscados.has(r.folio)) conflictos.push(`la guía Nº ${r.folio} ya está en la factura Nº ${f.folio}`);
      }
    }
    if (facturas.length === 0 || page >= totalPaginas || facturas.some((f) => f.id <= desdeId)) break;
  }
  return conflictos;
}

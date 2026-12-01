import "server-only";

import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { traerTodasLasFilas } from "@/lib/supabase/paginar";
import { dividirEnLotes } from "@/lib/util/lotes";
import { unificarCentros } from "@/lib/ventas/centros";
import { guiasNuevasDeHoy, lineasDeHoy } from "@/lib/ventas/hoy";
import { centrosOficiales, empresasPorCliente, esBins, hoyChile } from "@/lib/ventas/indicadores";

/**
 * Datos de los reportes por empresa (Cermaq, Multiexport, Yadran), leidos de
 * ventas_guias / ventas_lineas: lo sincronizado cada manana desde Relbase.
 * Lo emitido hoy se lee directo de Relbase (lib/ventas/hoy), para poder
 * cerrar un reporte el mismo dia del ultimo despacho (Hugo, 06-11).
 * Reglas de Hugo (04-nov-2026):
 * - Sin anuladas ni guias de transporte de bins (las de Multi X las agrega el
 *   a mano, porque las verifica con otras fuentes).
 * - Valores siempre netos.
 * - El periodo lo elige el a mano (no despacha siempre los mismos dias).
 * - Cermaq va en dos columnas, zona SUR y zona NORTE, con un solo periodo
 *   (cada quincena envia ambas zonas).
 */

export const EMPRESAS_REPORTE = ["CERQ", "MTX", "YDR"] as const;
export type EmpresaReporte = (typeof EMPRESAS_REPORTE)[number];

export const NOMBRE_EMPRESA_REPORTE: Record<EmpresaReporte, string> = {
  CERQ: "Cermaq",
  MTX: "Multiexport",
  YDR: "Yadran",
};

export type Zona = "SUR" | "NORTE";

/** Centros de Cermaq en zona norte (sin tildes ni signos). El resto es sur. */
const CERMAQ_NORTE = ["JACAFF", "ESTERO CONCHE", "ALDUNATE"];

const sinSignos = (t: string) =>
  t.toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Z0-9]+/g, " ").trim();

export function zonaCermaq(centro: string): Zona {
  return CERMAQ_NORTE.includes(sinSignos(centro)) ? "NORTE" : "SUR";
}

export interface GuiaReporte {
  dteId: number;
  folio: number;
  /** yyyy-mm-dd */
  fecha: string;
  /** Nombre del centro ya unificado ("Churrecue Base" y "CHURRECUE BASE" son uno). */
  centro: string;
  neto: number;
  zona: Zona | null;
}

export interface LineaReporte {
  dteId: number;
  linea: number;
  codigo: string;
  producto: string;
  cantidad: number;
  precio: number;
}

/** Desde esta fecha hay guias sincronizadas. */
const DESDE_SIEMPRE = "2026-01-01";

async function clienteDe(empresa: EmpresaReporte): Promise<number | null> {
  const porCliente = await empresasPorCliente();
  for (const [cliente, codigo] of porCliente) if (codigo === empresa) return cliente;
  return null;
}

/** Guias del periodo; sinHoy = Relbase no respondio y pueden faltar las emitidas hoy. */
export interface GuiasDelPeriodo {
  guias: GuiaReporte[];
  sinHoy: boolean;
}

type FilaGuia = { dte_id: number; folio: number; fecha: string; contacto: string | null; monto_neto: number };

const esCodigoBins = (codigo: string | null) => (codigo ?? "").toUpperCase().startsWith("O-TB-");

/** Guias de hoy de la empresa que la sincronizacion todavia no trajo, sin anuladas ni bins. */
async function deHoy(cliente: number): Promise<FilaGuia[]> {
  const { guias } = await guiasNuevasDeHoy();
  return guias
    .filter((g) => g.customer_id === cliente && g.sii_status !== "cancel" && !esBins(g.contact))
    .filter((g) => !lineasDeHoy(g.id).some((l) => esCodigoBins(l.codigo)))
    .map((g) => ({ dte_id: g.id, folio: g.folio, fecha: g.start_date, contacto: g.contact, monto_neto: g.amount_neto }));
}

/**
 * Guias validas de la empresa entre dos fechas (incluidas), sin anuladas ni
 * bins. Las bins se reconocen por el contacto o por un producto O-TB-.
 * Si el periodo llega a hoy, suma lo emitido hoy leido de Relbase.
 */
export async function guiasDeEmpresa(empresa: EmpresaReporte, desde = DESDE_SIEMPRE, hasta = "2999-12-31"): Promise<GuiasDelPeriodo> {
  const cliente = await clienteDe(empresa);
  if (cliente == null) return { guias: [], sinHoy: false };
  const supabase = getSupabaseServiceClient();
  const hoy = hoyChile();
  const incluyeHoy = desde <= hoy && hoy <= hasta;
  const [filas, hoyLeido] = await Promise.all([
    traerTodasLasFilas((d, h) =>
      supabase
        .from("ventas_guias")
        .select("dte_id, folio, fecha, contacto, monto_neto")
        .eq("customer_id", cliente)
        .eq("anulada", false)
        .gte("fecha", desde)
        .lte("fecha", hasta)
        .order("dte_id")
        .range(d, h)
    ),
    incluyeHoy
      ? deHoy(cliente).catch((err) => {
          console.error("Reportes: no se pudieron leer de Relbase las guias de hoy", err);
          return null;
        })
      : Promise.resolve([] as FilaGuia[]),
  ]);
  const candidatas = filas.filter((g) => !esBins(g.contacto));

  // Guias con un producto de transporte de bins aunque el contacto sea un centro.
  const binsPorCodigo = new Set<number>();
  for (const ids of dividirEnLotes(candidatas.map((g) => g.dte_id), 300)) {
    const { data, error } = await supabase.from("ventas_lineas").select("dte_id").in("dte_id", ids).ilike("codigo", "O-TB-%");
    if (error) throw new Error(`No se pudieron leer las líneas: ${error.message}`);
    for (const l of data ?? []) binsPorCodigo.add(Number(l.dte_id));
  }
  const validas: FilaGuia[] = [...candidatas.filter((g) => !binsPorCodigo.has(Number(g.dte_id))), ...(hoyLeido ?? [])];

  // Centro de la lista oficial (Empresas) cuando el contacto esta en ella como centro o traspaso:
  // «STOKES» es Stokes 753 (Hugo, 01-12-2026). Asi el reporte y las facturas muestran los mismos centros.
  const centroDe = await centrosOficiales();
  const nombreBase = (g: FilaGuia) => {
    const contacto = (g.contacto ?? "").trim();
    if (!contacto) return "SIN CENTRO";
    const o = centroDe(cliente, contacto);
    return !o.nuevo && (o.tipo === "centro" || o.tipo === "traspaso") ? o.centro.toUpperCase() : contacto;
  };

  const conteo = new Map<string, number>();
  for (const g of validas) {
    const c = nombreBase(g);
    conteo.set(c, (conteo.get(c) ?? 0) + 1);
  }
  const nombreDe = unificarCentros([...conteo].map(([nombre, guias]) => ({ nombre, guias })));

  const guias = validas.map((g) => {
    const original = nombreBase(g);
    const centro = nombreCompleto(nombreDe.get(original) ?? original);
    return {
      dteId: Number(g.dte_id),
      folio: Number(g.folio),
      fecha: String(g.fecha),
      centro,
      neto: Math.round(Number(g.monto_neto) || 0),
      zona: empresa === "CERQ" ? zonaCermaq(centro) : null,
    };
  });
  return { guias, sinHoy: hoyLeido == null };
}

/** "P Victoria" -> "PUNTA VICTORIA", "OF. MUELLE UCO" -> "OFICINA MUELLE UCO" (como escribe Hugo los reportes). */
function nombreCompleto(nombre: string): string {
  return nombre
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .replace(/^P\.? /, "PUNTA ")
    .replace(/^OF\.? /, "OFICINA ")
    .replace(/^BASE CHURRECUE$/, "CHURRECUE BASE");
}

/** Productos de las guias dadas (detalle de Multi X). */
export async function lineasDeGuias(dteIds: number[]): Promise<LineaReporte[]> {
  const supabase = getSupabaseServiceClient();
  const lotes = await Promise.all(
    dividirEnLotes(dteIds, 150).map((ids) =>
      traerTodasLasFilas((d, h) =>
        supabase
          .from("ventas_lineas")
          .select("dte_id, linea, codigo, nombre, cantidad, precio")
          .in("dte_id", ids)
          .order("dte_id")
          .order("linea")
          .range(d, h)
      )
    )
  );
  const sincronizadas = lotes.flat().map((l) => ({
    dteId: Number(l.dte_id),
    linea: Number(l.linea),
    codigo: l.codigo ?? "",
    producto: l.nombre ?? "",
    cantidad: Number(l.cantidad),
    precio: Number(l.precio),
  }));
  // Las de hoy aun no estan en Supabase: sus productos quedaron leidos de Relbase en guiasDeEmpresa.
  const conLineas = new Set(sincronizadas.map((l) => l.dteId));
  const deHoyLeidas = dteIds
    .filter((id) => !conLineas.has(id))
    .flatMap((id) =>
      lineasDeHoy(id).map((l, i) => ({
        dteId: id,
        linea: i + 1,
        codigo: l.codigo ?? "",
        producto: l.nombre ?? "",
        cantidad: l.cantidad,
        precio: l.precio,
      }))
    );
  return [...sincronizadas, ...deHoyLeidas];
}

/** Guias sin productos cargados todavia (la sincronizacion los trae de a poco). */
export async function guiasSinDetalle(dteIds: number[]): Promise<number[]> {
  const supabase = getSupabaseServiceClient();
  const faltan: number[] = [];
  for (const ids of dividirEnLotes(dteIds, 300)) {
    const { data } = await supabase.from("ventas_guias").select("folio").in("dte_id", ids).eq("lineas_cargadas", false);
    for (const g of data ?? []) faltan.push(Number(g.folio));
  }
  return faltan;
}

/** Periodo valido yyyy-mm-dd..yyyy-mm-dd, o null. */
export function rango(desde: string, hasta: string): { desde: string; hasta: string } | null {
  const ok = (t: string) => /^\d{4}-\d{2}-\d{2}$/.test(t);
  if (!ok(desde) || !ok(hasta)) return null;
  return desde <= hasta ? { desde, hasta } : { desde: hasta, hasta: desde };
}

export const enRango = (fecha: string, r: { desde: string; hasta: string } | null) => r != null && fecha >= r.desde && fecha <= r.hasta;

/** Ultimo reporte descargado de una empresa (se marca en el calendario). */
export interface UltimoReporte {
  desde: string;
  hasta: string;
  guias: number;
  /** yyyy-mm-dd, hora de Chile. */
  descargadoEl: string;
  usuario: string | null;
}

/**
 * Anota el reporte con su lista exacta de guias (desde el 01-12-2026, para
 * facturar desde el). Si un reporte identico de la misma empresa ya estaba
 * guardado (mismo periodo y mismas guias), devuelve ese en vez de repetirlo.
 * Devuelve el id, o null si no se pudo anotar (la descarga sigue igual).
 */
export async function registrarDescarga(
  empresa: EmpresaReporte,
  periodo: { desde: string; hasta: string },
  guias: GuiaReporte[],
  usuario: { id: string; nombre: string | null; email: string }
): Promise<string | null> {
  const supabase = getSupabaseServiceClient();
  const detalle = guias
    .map(({ dteId, folio, fecha, centro, neto }) => ({ dteId, folio, fecha, centro, neto }))
    .sort((a, b) => a.folio - b.folio);
  const firma = (lista: { folio: number; neto: number; centro: string }[]) =>
    lista.map((g) => `${g.folio}:${g.neto}:${g.centro}`).sort().join("|");

  const { data: previo } = await supabase
    .from("reportes_descargados")
    .select("id, detalle")
    .eq("empresa", empresa)
    .eq("desde", periodo.desde)
    .eq("hasta", periodo.hasta)
    .not("detalle", "is", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (previo?.detalle && firma(previo.detalle) === firma(detalle)) return previo.id;

  const { data, error } = await supabase
    .from("reportes_descargados")
    .insert({
      empresa,
      desde: periodo.desde,
      hasta: periodo.hasta,
      guias: guias.length,
      monto_neto: guias.reduce((s, g) => s + g.neto, 0),
      detalle,
      usuario_id: usuario.id,
      usuario: usuario.nombre ?? usuario.email,
    })
    .select("id")
    .single();
  if (error) {
    console.error("Reportes: no se pudo anotar la descarga", error.message);
    return null;
  }
  return data.id;
}

export async function ultimoReporte(empresa: EmpresaReporte): Promise<UltimoReporte | null> {
  const { data, error } = await getSupabaseServiceClient()
    .from("reportes_descargados")
    .select("desde, hasta, guias, usuario, created_at")
    .eq("empresa", empresa)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return {
    desde: String(data.desde),
    hasta: String(data.hasta),
    guias: Number(data.guias),
    descargadoEl: new Date(data.created_at).toLocaleDateString("en-CA", { timeZone: "America/Santiago" }),
    usuario: data.usuario,
  };
}

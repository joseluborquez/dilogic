import type { GuiaDeReporte } from "@/lib/supabase/types";

/**
 * Arma las facturas de un reporte: una por centro con el neto total de sus
 * guias, igual que las que Hugo emitia a mano en Relbase (Yadran, 30-11-2026).
 * Un centro con mas guias que el tope de referencias va en varias facturas.
 * Puro (sin Relbase ni base de datos) para poder mostrar y emitir lo mismo.
 */

export interface FacturaPropuesta {
  centro: string;
  parte: number;
  /** Partes del centro en total (1 = una sola factura). */
  partes: number;
  nombreFactura: string;
  glosa: string;
  guias: { dteId: number; folio: number; fecha: string; neto: number }[];
  neto: number;
}

const MESES = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE"];

/** "2026-11-23" -> "NOVIEMBRE 2026": el mes en que termina el periodo del reporte. */
export function periodoPorDefecto(hasta: string): string {
  const [anio, mes] = hasta.split("-").map(Number);
  return `${MESES[mes - 1]} ${anio}`;
}

export function textoGlosa(plantilla: string, nombreFactura: string, periodo: string): string {
  return plantilla
    .replaceAll("{CENTRO}", nombreFactura.trim().toUpperCase())
    .replaceAll("{PERIODO}", periodo.trim().toUpperCase())
    .replace(/\s+/g, " ")
    .trim();
}

export function armarFacturas(
  guias: GuiaDeReporte[],
  opciones: {
    plantilla: string;
    periodo: string;
    maxReferencias: number;
    /** Nombre en la factura por centro del reporte; si falta, el del reporte. */
    nombres: Record<string, string>;
    /** Parte desde la que se numera cada centro (si ya tiene facturas emitidas de este reporte). */
    partesUsadas?: Record<string, number>;
  }
): FacturaPropuesta[] {
  const porCentro = new Map<string, GuiaDeReporte[]>();
  for (const g of guias) porCentro.set(g.centro, [...(porCentro.get(g.centro) ?? []), g]);

  const facturas: FacturaPropuesta[] = [];
  for (const centro of [...porCentro.keys()].sort((a, b) => a.localeCompare(b, "es"))) {
    const lista = porCentro.get(centro)!.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.folio - b.folio);
    const nombreFactura = (opciones.nombres[centro] ?? "").trim() || centro;
    const glosa = textoGlosa(opciones.plantilla, nombreFactura, opciones.periodo);
    const grupos: GuiaDeReporte[][] = [];
    for (let i = 0; i < lista.length; i += opciones.maxReferencias) grupos.push(lista.slice(i, i + opciones.maxReferencias));
    const desde = opciones.partesUsadas?.[centro] ?? 0;
    grupos.forEach((grupo, i) =>
      facturas.push({
        centro,
        parte: desde + i + 1,
        partes: grupos.length,
        nombreFactura,
        glosa,
        guias: grupo.map(({ dteId, folio, fecha, neto }) => ({ dteId, folio, fecha, neto })),
        neto: grupo.reduce((s, g) => s + g.neto, 0),
      })
    );
  }
  return facturas;
}

/** "2026-11-23" -> "23-11-2026" (formato de Relbase). */
export const aDDMMYYYY = (iso: string) => iso.split("-").reverse().join("-");

/** Suma dias a una fecha yyyy-mm-dd. */
export function sumarDias(iso: string, dias: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

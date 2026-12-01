import "server-only";

import { getSupabaseServiceClient } from "@/lib/supabase/server";
import type { Factura, FacturacionEmpresa, ReporteDescargado } from "@/lib/supabase/types";

/** Datos fijos de facturacion de la empresa, o null si no factura desde la app. */
export async function configFacturacion(empresa: string): Promise<FacturacionEmpresa | null> {
  const { data } = await getSupabaseServiceClient()
    .from("facturacion_empresas")
    .select("*")
    .eq("empresa", empresa)
    .eq("activo", true)
    .maybeSingle();
  return data ? { ...data, nombres_centro: (data.nombres_centro ?? {}) as Record<string, string> } : null;
}

export async function obtenerReporte(id: string): Promise<ReporteDescargado | null> {
  const { data } = await getSupabaseServiceClient().from("reportes_descargados").select("*").eq("id", id).maybeSingle();
  return data ?? null;
}

export async function facturasDeReporte(reporteId: string): Promise<Factura[]> {
  const { data, error } = await getSupabaseServiceClient()
    .from("facturas")
    .select("*")
    .eq("reporte_id", reporteId)
    .order("centro")
    .order("parte");
  if (error) throw new Error(`No se pudieron leer las facturas: ${error.message}`);
  return data ?? [];
}

/** Reporte guardado con el estado de su facturacion, para la lista de /reportes. */
export interface ReporteGuardado {
  id: string;
  desde: string;
  hasta: string;
  guias: number;
  neto: number;
  creadoEl: string;
  usuario: string | null;
  facturadas: number;
  porRevisar: number;
}

/** Ultimos reportes con detalle (desde el 01-12-2026) de la empresa y cuantas facturas salieron de cada uno. */
export async function reportesGuardados(empresa: string, limite = 6): Promise<ReporteGuardado[]> {
  const supabase = getSupabaseServiceClient();
  const { data: reportes } = await supabase
    .from("reportes_descargados")
    .select("id, desde, hasta, guias, monto_neto, usuario, created_at")
    .eq("empresa", empresa)
    .not("detalle", "is", null)
    .order("created_at", { ascending: false })
    .limit(limite);
  if (!reportes?.length) return [];
  const { data: facturas } = await supabase
    .from("facturas")
    .select("reporte_id, estado, diferencias, sii_estado")
    .in("reporte_id", reportes.map((r) => r.id));
  return reportes.map((r) => {
    const propias = (facturas ?? []).filter((f) => f.reporte_id === r.id);
    return {
      id: r.id,
      desde: String(r.desde),
      hasta: String(r.hasta),
      guias: Number(r.guias),
      neto: Number(r.monto_neto),
      creadoEl: new Date(r.created_at).toLocaleDateString("en-CA", { timeZone: "America/Santiago" }),
      usuario: r.usuario,
      facturadas: propias.filter((f) => f.estado === "emitida").length,
      porRevisar: propias.filter(
        (f) =>
          f.estado === "incierta" ||
          f.estado === "error" ||
          f.estado === "emitiendo" ||
          (f.estado === "emitida" && (f.diferencias != null || /reject|rechaz|repar/i.test(f.sii_estado ?? "")))
      ).length,
    };
  });
}

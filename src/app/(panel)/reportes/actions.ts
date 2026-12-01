"use server";

import { redirect } from "next/navigation";
import { requerirAdmin } from "@/lib/auth/sesion";
import { EMPRESAS_REPORTE, guiasDeEmpresa, rango, registrarDescarga, type EmpresaReporte } from "@/lib/reportes/datos";

/**
 * «Facturar este período» (solo administradores): guarda el reporte con sus
 * guias, igual que al descargar el Excel, y abre la pantalla de facturacion.
 */
export async function facturarPeriodoAction(formData: FormData): Promise<void> {
  const usuario = await requerirAdmin();
  const empresa = String(formData.get("empresa") ?? "") as EmpresaReporte;
  const periodo = rango(String(formData.get("desde") ?? ""), String(formData.get("hasta") ?? ""));
  if (!EMPRESAS_REPORTE.includes(empresa) || !periodo) redirect("/reportes");

  const { guias, sinHoy } = await guiasDeEmpresa(empresa, periodo.desde, periodo.hasta);
  const volver = `/reportes?${new URLSearchParams({ ...(empresa === "CERQ" ? {} : { empresa }), ...periodo })}`;
  // Sin las guias de hoy el reporte quedaria incompleto: mejor no guardarlo.
  if (sinHoy || guias.length === 0) redirect(volver);
  const id = await registrarDescarga(empresa, periodo, guias, usuario);
  if (!id) redirect(volver);
  redirect(`/reportes/facturar/${id}`);
}

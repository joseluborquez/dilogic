"use server";

import { requerirAdmin } from "@/lib/auth/sesion";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { crearFactura, listarFacturasPagina, obtenerCliente, obtenerDte, RelbaseApiError } from "@/lib/relbase/client";
import { obtenerEstadoConexion } from "@/lib/relbase/oauth";
import { REFERENCIA_GUIA_DESPACHO, type RelbaseCrearFacturaPayload, type RelbaseDteReferencia } from "@/lib/relbase/types";
import { aDDMMYYYY, armarFacturas, sumarDias } from "@/lib/facturacion/armar";
import { configFacturacion, facturasDeReporte, obtenerReporte } from "@/lib/facturacion/datos";
import { conflictosRecientes, revisarParaFacturar, TOMADAS, verificarEmitidas, verificarFactura } from "@/lib/facturacion/controles";
import { hoyChile } from "@/lib/ventas/indicadores";
import { pesos } from "@/lib/util/formato";
import type { Factura } from "@/lib/supabase/types";

/**
 * Facturacion desde un reporte guardado (solo administradores). Nunca se
 * llama a revalidatePath aqui: rehace la pantalla, que lee Relbase, y puede
 * dejar la emision colgada (ver Traspaso, 26-11-2026).
 *
 * Controles (Hugo, 01-12-2026: «esto no puede fallar»):
 * - Preparar repite la revision completa contra Relbase y exige que el
 *   resultado sea exactamente lo que el administrador vio y confirmo.
 * - Cada guia se reserva en facturas_guias (llave primaria) al tomar la
 *   factura: dos facturas de la app no pueden llevar la misma guia.
 * - Antes de cada factura se revisan las facturas nuevas en Relbase.
 * - Despues de cada factura se relee en Relbase y se compara; ante cualquier
 *   diferencia la emision se detiene.
 */

type Fallo = { status: "error"; mensaje: string };
const fallo = (mensaje: string): Fallo => ({ status: "error", mensaje });

const textoError = (err: unknown) => {
  if (err instanceof RelbaseApiError) {
    const body = err.body as { error?: unknown; message?: unknown; meta?: { message?: unknown } } | undefined;
    const detalle = body?.error ?? body?.message ?? body?.meta?.message;
    return `Relbase respondió ${err.status}: ${typeof detalle === "string" ? detalle : JSON.stringify(detalle ?? body ?? "").slice(0, 300)}`;
  }
  return err instanceof Error ? err.message : String(err);
};

/** Una factura en «emitiendo» por mas que esto se da por colgada (la funcion tiene tope de 300 s). */
const MINUTOS_COLGADA = 6;

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Lo que el administrador vio en pantalla al confirmar. */
export interface Esperado {
  facturas: number;
  neto: number;
  folios: number[];
}

/**
 * Deja listas para emitir las facturas del reporte: repite la revision
 * completa en el servidor (no se confia en el navegador), exige que no haya
 * nada que bloquee y que el resultado sea igual a lo confirmado, y reemplaza
 * las pendientes anteriores.
 */
export async function prepararFacturasAction(
  reporteId: string,
  ajustes: { periodo: string; nombres: Record<string, string>; esperado: Esperado }
): Promise<{ status: "ok"; facturas: number } | Fallo> {
  const usuario = await requerirAdmin();
  const periodo = (ajustes.periodo ?? "").trim();
  if (!periodo || periodo.length > 40) return fallo("Escribe el período que va en el texto de la factura (por ejemplo NOVIEMBRE 2026).");

  const reporte = await obtenerReporte(reporteId);
  if (!reporte?.detalle) return fallo("No se encontró el reporte guardado.");
  const config = await configFacturacion(reporte.empresa);
  if (!config) return fallo("Esta empresa no tiene la facturación activada.");
  const conexion = await obtenerEstadoConexion();
  if (conexion.estado !== "conectada") return fallo("Relbase no está conectado. Conéctalo en Empresas.");
  if (conexion.scopesFaltantes.includes("documents:write")) return fallo("La conexión con Relbase no tiene permiso para emitir. Hay que reautorizar en Empresas.");

  const supabase = getSupabaseServiceClient();
  let previas = await facturasDeReporte(reporteId);
  if (previas.some((f) => f.estado === "emitiendo" || f.estado === "incierta")) {
    return fallo("Hay una factura de este reporte por revisar. Resuélvela antes de emitir otras.");
  }
  await verificarEmitidas(previas, config);
  previas = await facturasDeReporte(reporteId);

  let revision;
  try {
    revision = await revisarParaFacturar(reporte, config, previas);
  } catch (err) {
    return fallo(`No se pudo revisar en Relbase: ${textoError(err)}. No se emitió nada.`);
  }
  if (revision.bloqueado) {
    const motivos = revision.controles.filter((c) => c.estado === "bloquea").map((c) => c.titulo);
    return fallo(`No se emitió nada. Falló el control: ${motivos.join(" · ")}. Recarga la página para ver el detalle.`);
  }

  const tomadas = previas.filter((f) => TOMADAS.has(f.estado));
  const partesUsadas: Record<string, number> = {};
  for (const f of tomadas) partesUsadas[f.centro] = Math.max(partesUsadas[f.centro] ?? 0, f.parte);

  const nombres = { ...config.nombres_centro };
  for (const [centro, nombre] of Object.entries(ajustes.nombres ?? {})) {
    const limpio = String(nombre ?? "").trim().toUpperCase().slice(0, 60);
    if (limpio && limpio !== centro) nombres[centro] = limpio;
    else delete nombres[centro];
  }

  const propuestas = armarFacturas(revision.facturables, {
    plantilla: config.glosa,
    periodo,
    maxReferencias: config.max_referencias,
    nombres,
    partesUsadas,
  });
  if (propuestas.length === 0) return fallo("No quedan guías por facturar en este reporte.");

  // Lo que se va a emitir debe ser exactamente lo que se confirmo en pantalla.
  const neto = propuestas.reduce((s, p) => s + p.neto, 0);
  const folios = propuestas.flatMap((p) => p.guias.map((g) => g.folio)).sort((a, b) => a - b);
  const vistos = [...(ajustes.esperado?.folios ?? [])].sort((a, b) => a - b);
  if (
    propuestas.length !== ajustes.esperado?.facturas ||
    neto !== ajustes.esperado?.neto ||
    folios.length !== vistos.length ||
    folios.some((f, i) => f !== vistos[i])
  ) {
    return fallo(
      `Algo cambió en Relbase desde que abriste la página (ahora son ${propuestas.length} facturas por ${pesos(neto)} neto). No se emitió nada: recarga y revisa de nuevo.`
    );
  }
  if (new Set(folios).size !== folios.length) return fallo("Una guía quedó en dos facturas. No se emitió nada.");

  // Dos centros distintos con el mismo nombre en la factura se confundirian.
  const porNombre = new Map<string, string>();
  for (const p of propuestas) {
    const otro = porNombre.get(p.nombreFactura);
    if (otro && otro !== p.centro) return fallo(`${otro} y ${p.centro} quedaron con el mismo nombre en la factura (${p.nombreFactura}). Cambia uno.`);
    porNombre.set(p.nombreFactura, p.centro);
  }
  const sinReemplazar = propuestas.find((p) => /[{}]/.test(p.glosa));
  if (sinReemplazar) return fallo(`El texto de la factura quedó incompleto: «${sinReemplazar.glosa}».`);

  // Las pendientes (y las rechazadas por Relbase) no se emitieron: se reemplazan por las recien armadas.
  const { error: errBorrar } = await supabase
    .from("facturas")
    .delete()
    .eq("reporte_id", reporteId)
    .in("estado", ["pendiente", "error"]);
  if (errBorrar) return fallo(`No se pudieron preparar las facturas: ${errBorrar.message}`);

  const fecha = hoyChile();
  const { error } = await supabase.from("facturas").insert(
    propuestas.map((p) => ({
      reporte_id: reporteId,
      empresa: reporte.empresa,
      centro: p.centro,
      parte: p.parte,
      nombre_factura: p.nombreFactura,
      glosa: p.glosa,
      guias: p.guias,
      monto_neto: p.neto,
      fecha_emision: fecha,
      fecha_vencimiento: sumarDias(fecha, config.dias_vencimiento),
      estado: "pendiente" as const,
      revisado_hasta_dte: revision.ultimaFacturaRelbase,
      usuario_id: usuario.id,
      usuario: usuario.nombre ?? usuario.email,
    }))
  );
  if (error) return fallo(`No se pudieron preparar las facturas: ${error.message}. No se emitió nada.`);

  // Nombres de centro recordados para la proxima vez.
  await supabase
    .from("facturacion_empresas")
    .update({ nombres_centro: nombres, updated_at: new Date().toISOString() })
    .eq("empresa", reporte.empresa);

  return { status: "ok", facturas: propuestas.length };
}

export type ResultadoFactura =
  | { status: "emitida"; id: string; nombre: string; folio: number; quedan: number }
  | { status: "rechazada"; id: string; nombre: string; mensaje: string; quedan: number }
  | { status: "incierta"; id: string; nombre: string; mensaje: string }
  | { status: "diferencias"; id: string; nombre: string; folio: number; mensaje: string }
  | { status: "listo" }
  | Fallo;

/** Vuelve una factura a «pendiente» o «error» y suelta sus guias reservadas. */
async function soltar(f: Factura, estado: "pendiente" | "error", mensaje: string | null) {
  const supabase = getSupabaseServiceClient();
  await supabase.from("facturas_guias").delete().eq("factura_id", f.id);
  await supabase.from("facturas").update({ estado, mensaje_error: mensaje }).eq("id", f.id);
}

/**
 * Emite UNA factura pendiente del reporte. El navegador la llama una y otra
 * vez hasta que no quedan: cada llamada es corta y el folio se anota apenas
 * sale, asi que un corte nunca duplica una factura.
 */
export async function emitirSiguienteFacturaAction(reporteId: string): Promise<ResultadoFactura> {
  await requerirAdmin();
  const supabase = getSupabaseServiceClient();

  // Nada sale si otra factura del reporte quedo por revisar o con diferencias.
  const previas = await facturasDeReporte(reporteId);
  const trabada = previas.find(
    (f) => f.estado === "emitiendo" || f.estado === "incierta" || (f.estado === "emitida" && (f.diferencias || !f.verificada_en))
  );
  if (trabada) return fallo(`La factura de ${etiqueta(trabada)} está por revisar. Se detuvo la emisión.`);

  const siguiente = previas.find((f) => f.estado === "pendiente");
  if (!siguiente) return { status: "listo" };

  // Candado: solo una llamada puede pasar la factura de pendiente a emitiendo.
  const { data: tomada } = await supabase
    .from("facturas")
    .update({ estado: "emitiendo", tomada_en: new Date().toISOString() })
    .eq("id", siguiente.id)
    .eq("estado", "pendiente")
    .select("*")
    .maybeSingle();
  if (!tomada) return fallo("Esa factura ya se está emitiendo en otra pestaña. Espera y recarga la página.");

  const quedan = async () => {
    const { count } = await supabase
      .from("facturas")
      .select("id", { count: "exact", head: true })
      .eq("reporte_id", reporteId)
      .eq("estado", "pendiente");
    return count ?? 0;
  };

  // Reserva de guias: la llave primaria (empresa, folio) impide que otra factura de la app las lleve.
  const { error: errReserva } = await supabase
    .from("facturas_guias")
    .insert(tomada.guias.map((g) => ({ empresa: tomada.empresa, folio: g.folio, factura_id: tomada.id })));
  if (errReserva) {
    await supabase.from("facturas").update({ estado: "error", mensaje_error: "Una de sus guías ya está en otra factura de la app." }).eq("id", tomada.id);
    return fallo(`${etiqueta(tomada)}: una de sus guías ya está en otra factura de la app. No se emitió. Recarga la página.`);
  }

  const config = await configFacturacion(tomada.empresa);
  if (!config) {
    await soltar(tomada, "pendiente", null);
    return fallo("Esta empresa no tiene la facturación activada.");
  }

  // Facturas creadas en Relbase despues de preparar (a mano, por ejemplo) con alguna de estas guias.
  try {
    const conocidas = new Set(previas.filter((f) => f.dte_id && f.verificada_en && !f.diferencias).map((f) => Number(f.dte_id)));
    const conflictos = await conflictosRecientes(
      config.customer_id,
      Number(tomada.revisado_hasta_dte ?? 0),
      tomada.guias.map((g) => g.folio),
      conocidas
    );
    if (conflictos.length) {
      const mensaje = `No se emitió: ${conflictos.join("; ")}.`;
      await soltar(tomada, "error", mensaje);
      return fallo(`${etiqueta(tomada)}: ${mensaje} Recarga la página: el reporte se vuelve a revisar.`);
    }
  } catch (err) {
    await soltar(tomada, "pendiente", null);
    return fallo(`No se pudo revisar en Relbase antes de emitir (${textoError(err)}). No se emitió ${etiqueta(tomada)}.`);
  }

  let payload: RelbaseCrearFacturaPayload;
  try {
    payload = await armarPayload(tomada);
  } catch (err) {
    // Nada salio hacia Relbase: vuelve a pendiente.
    await soltar(tomada, "pendiente", null);
    return fallo(`No se pudo preparar la factura de ${tomada.nombre_factura}: ${textoError(err)}. No se emitió.`);
  }
  await supabase.from("facturas").update({ payload }).eq("id", tomada.id);

  let creada;
  try {
    creada = await crearFactura(payload, tomada.id);
  } catch (err) {
    // 4xx: Relbase la rechazo y no la emitio. Otro error (5xx, red): pudo quedar emitida.
    const rechazada = err instanceof RelbaseApiError && err.status >= 400 && err.status < 500;
    const mensaje = textoError(err);
    if (rechazada) {
      await soltar(tomada, "error", mensaje);
      return { status: "rechazada", id: tomada.id, nombre: etiqueta(tomada), mensaje, quedan: await quedan() };
    }
    await supabase.from("facturas").update({ estado: "incierta", mensaje_error: mensaje }).eq("id", tomada.id);
    return { status: "incierta", id: tomada.id, nombre: etiqueta(tomada), mensaje };
  }

  const folio = Number(creada.folio);
  const emitidaEn = new Date().toISOString();
  await supabase
    .from("facturas")
    .update({ estado: "emitida", dte_id: creada.id, folio, mensaje_error: null, emitida_en: emitidaEn })
    .eq("id", tomada.id);
  const emitida: Factura = { ...tomada, estado: "emitida", dte_id: creada.id, folio, mensaje_error: null, emitida_en: emitidaEn };

  // Releer en Relbase y comparar con lo enviado (hasta 3 intentos: Relbase puede tardar en dejarla lista).
  let diferencias: string[] | null = null;
  for (let intento = 0; intento < 3 && diferencias == null; intento++) {
    if (intento > 0) await esperar(2000);
    try {
      diferencias = (await verificarFactura(emitida, config)).diferencias;
    } catch (err) {
      console.error("Facturación: no se pudo releer la factura recién emitida", folio, err);
    }
  }
  if (diferencias == null) {
    return {
      status: "diferencias",
      id: tomada.id,
      nombre: etiqueta(tomada),
      folio,
      mensaje: "se emitió, pero no se pudo releer en Relbase para comprobarla. Usa «Comprobar» antes de seguir.",
    };
  }
  if (diferencias.length) {
    return { status: "diferencias", id: tomada.id, nombre: etiqueta(tomada), folio, mensaje: `no calza con lo enviado: ${diferencias.join("; ")}` };
  }
  return { status: "emitida", id: tomada.id, nombre: etiqueta(tomada), folio, quedan: await quedan() };
}

const etiqueta = (f: Factura) => `${f.nombre_factura}${f.parte > 1 ? ` (parte ${f.parte})` : ""}`;

async function armarPayload(f: Factura): Promise<RelbaseCrearFacturaPayload> {
  const config = await configFacturacion(f.empresa);
  if (!config) throw new Error("la empresa no tiene la facturación activada");
  const cliente = await obtenerCliente(config.customer_id);
  if (!cliente) throw new Error("Relbase no encontró el cliente");
  if (!cliente.rut) throw new Error("el cliente no tiene RUT en Relbase");
  const ciudad = config.city_id ?? cliente.city_id;
  const comuna = config.commune_id ?? cliente.commune_id;
  if (!cliente.address || !ciudad || !comuna) throw new Error("el cliente no tiene dirección, ciudad y comuna en Relbase");
  const neto = Math.round(f.guias.reduce((s, g) => s + g.neto, 0));
  if (neto !== Math.round(Number(f.monto_neto)) || neto <= 0) throw new Error("el monto no cuadra con sus guías");
  if (f.guias.length === 0 || f.guias.length > config.max_referencias) throw new Error(`la factura debe tener entre 1 y ${config.max_referencias} guías`);
  if (new Set(f.guias.map((g) => g.folio)).size !== f.guias.length) throw new Error("repite una guía");
  if (f.guias.some((g) => !/^\d{4}-\d{2}-\d{2}$/.test(g.fecha) || g.fecha > f.fecha_emision)) {
    throw new Error("una guía tiene fecha inválida o posterior a la factura");
  }
  if (/[{}]/.test(f.glosa) || !f.glosa.trim()) throw new Error("el texto de la factura está incompleto");
  return {
    type_document: 33,
    start_date: aDDMMYYYY(f.fecha_emision),
    end_date: aDDMMYYYY(f.fecha_vencimiento),
    customer_id: config.customer_id,
    address: cliente.address,
    city_id: ciudad,
    commune_id: comuna,
    type_payment_id: config.type_payment_id,
    ...(config.seller_id ? { seller_id: config.seller_id } : {}),
    ware_house_id: config.ware_house_id,
    comment: f.glosa,
    products: [{ product_id: config.product_id, price: neto, quantity: 1, tax_affected: true, description: f.glosa }],
    references: f.guias.map((g) => ({
      reference_id: REFERENCIA_GUIA_DESPACHO,
      folio_ref: String(g.folio),
      date_ref: aDDMMYYYY(g.fecha),
      rut_otr: cliente.rut,
    })),
  };
}

/**
 * Factura que quedo sin respuesta clara (o colgada en «emitiendo»): busca en
 * Relbase una factura del cliente con la misma fecha, el mismo neto y
 * exactamente las mismas guias. Si la encuentra, anota su folio y la
 * verifica; si no hay ninguna, la deja pendiente para volver a emitirla.
 * A una emitida la vuelve a releer y comparar. Solo lectura en Relbase.
 */
export async function revisarFacturaAction(
  facturaId: string
): Promise<{ status: "emitida"; folio: number; diferencias: string[] } | { status: "pendiente" } | Fallo> {
  await requerirAdmin();
  const supabase = getSupabaseServiceClient();
  const { data: f } = await supabase.from("facturas").select("*").eq("id", facturaId).maybeSingle();
  if (!f) return fallo("No se encontró la factura.");
  const config = await configFacturacion(f.empresa);
  if (!config) return fallo("Esta empresa no tiene la facturación activada.");

  if (f.estado === "emitida") {
    try {
      const { diferencias } = await verificarFactura(f, config);
      return { status: "emitida", folio: Number(f.folio), diferencias };
    } catch (err) {
      return fallo(`No se pudo releer en Relbase: ${textoError(err)}`);
    }
  }
  if (f.estado !== "incierta" && f.estado !== "emitiendo") return fallo("Esta factura no está por revisar.");
  if (f.estado === "emitiendo" && f.tomada_en && Date.now() - new Date(f.tomada_en).getTime() < MINUTOS_COLGADA * 60_000) {
    return fallo("Esta factura se está emitiendo ahora mismo. Espera unos minutos y vuelve a revisar.");
  }

  try {
    const neto = Math.round(Number(f.monto_neto));
    const folios = new Set(f.guias.map((g) => g.folio));
    const candidatas = [];
    for (let page = 1; page <= 3; page++) {
      const { facturas, totalPaginas } = await listarFacturasPagina(page);
      candidatas.push(
        ...facturas.filter(
          (x) =>
            x.customer_id === config.customer_id &&
            x.start_date === f.fecha_emision &&
            Math.round(Number(x.amount_neto)) === neto &&
            x.sii_status !== "cancel"
        )
      );
      if (page >= totalPaginas || facturas.some((x) => x.start_date < f.fecha_emision)) break;
    }
    // Calza solo si referencia exactamente las mismas guias.
    const mismas = [];
    for (const c of candidatas) {
      const refs = (((await obtenerDte(c.id)).references as RelbaseDteReferencia[] | undefined) ?? [])
        .filter((r) => r.tpo_doc_ref_id === REFERENCIA_GUIA_DESPACHO || String(r.code_ref ?? "") === "52")
        .map((r) => Number(r.folio_ref));
      if (refs.length === folios.size && refs.every((x) => folios.has(x))) mismas.push(c);
    }
    const { data: usadas } = await supabase.from("facturas").select("folio").neq("id", f.id).in("folio", mismas.map((c) => c.folio));
    const libres = mismas.filter((c) => !(usadas ?? []).some((u) => Number(u.folio) === Number(c.folio)));
    if (libres.length === 1) {
      const c = libres[0];
      await supabase
        .from("facturas")
        .update({ estado: "emitida", dte_id: c.id, folio: Number(c.folio), mensaje_error: null, emitida_en: new Date().toISOString() })
        .eq("id", f.id);
      const { diferencias } = await verificarFactura({ ...f, estado: "emitida", dte_id: c.id, folio: Number(c.folio) }, config);
      return { status: "emitida", folio: Number(c.folio), diferencias };
    }
    if (libres.length > 1) return fallo("Hay más de una factura en Relbase con esas mismas guías. Revísalo en Relbase.");
    if (candidatas.length > mismas.length) {
      return fallo("Hay una factura en Relbase con ese monto y fecha pero con otras guías. Revísala en Relbase antes de seguir.");
    }
    await soltar(f, "pendiente", null);
    return { status: "pendiente" };
  } catch (err) {
    return fallo(`No se pudo revisar en Relbase: ${textoError(err)}`);
  }
}

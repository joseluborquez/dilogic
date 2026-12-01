import Link from "next/link";
import { notFound } from "next/navigation";
import { requerirAdmin } from "@/lib/auth/sesion";
import { armarFacturas, periodoPorDefecto } from "@/lib/facturacion/armar";
import { configFacturacion, facturasDeReporte, obtenerReporte } from "@/lib/facturacion/datos";
import { revisarParaFacturar, siiRechazada, TOMADAS, verificarEmitidas, type Control, type GuiaExcluida } from "@/lib/facturacion/controles";
import { NOMBRE_EMPRESA_REPORTE, type EmpresaReporte } from "@/lib/reportes/datos";
import { fechaTexto } from "@/lib/reportes/excel";
import { entero, pesos } from "@/lib/util/formato";
import { Bloque } from "@/components/inicio/Bloque";
import { FacturarForm, type FacturaHecha } from "@/components/reportes/FacturarForm";

export const dynamic = "force-dynamic";
// Revisa el periodo completo en Relbase (unos 30 s) y las acciones de emitir corren aqui.
export const maxDuration = 300;

export default async function FacturarPage({ params }: { params: Promise<{ id: string }> }) {
  await requerirAdmin();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const reporte = await obtenerReporte(id);
  if (!reporte?.detalle) notFound();
  const empresa = NOMBRE_EMPRESA_REPORTE[reporte.empresa as EmpresaReporte] ?? reporte.empresa;
  const volver = `/reportes${reporte.empresa === "CERQ" ? "" : `?empresa=${reporte.empresa}`}`;

  const config = await configFacturacion(reporte.empresa);
  if (!config) {
    return (
      <Pantalla titulo={`Facturar · ${empresa}`} volver={volver}>
        <p className="vidrio p-6 text-sm">La facturación desde la app todavía no está activada para {empresa}.</p>
      </Pantalla>
    );
  }

  // Primero se releen en Relbase las facturas ya emitidas (estado SII y que calcen con lo enviado).
  await verificarEmitidas(await facturasDeReporte(id), config);
  const previas = await facturasDeReporte(id);
  const tomadas = previas.filter((f) => TOMADAS.has(f.estado));

  let revision: Awaited<ReturnType<typeof revisarParaFacturar>> | null = null;
  let errorRevision: string | null = null;
  try {
    revision = await revisarParaFacturar(reporte, config, previas);
  } catch (err) {
    errorRevision = err instanceof Error ? err.message : String(err);
  }

  const periodo = periodoPorDefecto(reporte.hasta);
  const partesUsadas: Record<string, number> = {};
  for (const f of tomadas) partesUsadas[f.centro] = Math.max(partesUsadas[f.centro] ?? 0, f.parte);
  const centros = revision ? [...new Set(revision.facturables.map((g) => g.centro))] : [];
  const nombres = Object.fromEntries(centros.map((c) => [c, config.nombres_centro[c] ?? c]));
  const propuestas = revision
    ? armarFacturas(revision.facturables, { plantilla: config.glosa, periodo, maxReferencias: config.max_referencias, nombres, partesUsadas })
    : [];

  const hechas: FacturaHecha[] = tomadas.map((f) => ({
    id: f.id,
    nombre: f.nombre_factura,
    parte: f.parte,
    guias: f.guias.length,
    neto: Number(f.monto_neto),
    estado: f.estado as FacturaHecha["estado"],
    folio: f.folio,
    mensaje: f.mensaje_error,
    sii: f.sii_estado,
    problema:
      f.estado !== "emitida"
        ? null
        : f.diferencias
          ? `No calza con lo enviado: ${f.diferencias}`
          : siiRechazada(f.sii_estado)
            ? `El SII la rechazó (${f.sii_estado})`
            : !f.verificada_en
              ? "Todavía no se pudo comprobar en Relbase"
              : null,
  }));

  return (
    <Pantalla titulo={`Facturar · ${empresa}`} volver={volver}>
      <Bloque
        titulo={`Reporte del ${fechaTexto(reporte.desde)} al ${fechaTexto(reporte.hasta)}`}
        comoLeer="Una factura por centro con el neto de sus guías; cada guía va como referencia."
      >
        <p className="text-sm text-ink-muted">
          {entero(reporte.guias)} {reporte.guias === 1 ? "guía" : "guías"} · {pesos(Number(reporte.monto_neto))} neto · guardado por {reporte.usuario ?? "—"}
        </p>
        {errorRevision && (
          <p role="alert" className="rounded-lg border border-line bg-surface-muted px-3 py-2 text-sm">
            No se pudo revisar en Relbase qué guías ya están facturadas ({errorRevision}). Recarga la página en unos minutos; sin esa
            revisión no se puede facturar.
          </p>
        )}
        {revision && revision.excluidas.length > 0 && <Excluidas lista={revision.excluidas} />}
      </Bloque>

      {/* Si algo impide emitir, los controles van arriba y abiertos; si todo cuadra, quedan en segundo plano al final. */}
      {revision?.bloqueado && <Controles lista={revision.controles} />}

      {revision && (
        <FacturarForm
          reporteId={id}
          periodoInicial={periodo}
          plantilla={config.glosa}
          maxReferencias={config.max_referencias}
          diasVencimiento={config.dias_vencimiento}
          guias={revision.facturables}
          nombresIniciales={nombres}
          partesUsadas={partesUsadas}
          hechas={hechas}
          hayPropuestas={propuestas.length > 0}
          bloqueado={revision.bloqueado}
        />
      )}

      {revision && !revision.bloqueado && <Controles lista={revision.controles} />}
    </Pantalla>
  );
}

function Pantalla({ titulo, volver, children }: { titulo: string; volver: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6">
      <header className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <h1 className="font-display text-3xl font-semibold">{titulo}</h1>
        <Link href={volver} className="text-sm text-ink-muted hover:text-teal">
          ← Volver a Reportes
        </Link>
      </header>
      {children}
    </div>
  );
}

function Controles({ lista }: { lista: Control[] }) {
  const fallan = lista.filter((c) => c.estado === "bloquea").length;
  const avisos = lista.filter((c) => c.estado === "aviso").length;
  const items = (
    <ul className="flex flex-col gap-1.5 text-sm">
      {lista.map((c) => (
        <li key={c.titulo} className="flex gap-2">
          <span aria-hidden className={`w-4 shrink-0 font-semibold ${c.estado === "ok" ? "text-valido" : c.estado === "aviso" ? "text-advertencia" : "text-error"}`}>
            {c.estado === "ok" ? "✓" : c.estado === "aviso" ? "!" : "✕"}
          </span>
          <div className="flex-1">
            <span className={c.estado === "bloquea" ? "font-medium" : ""}>{c.titulo}</span>
            <span className="sr-only">{c.estado === "ok" ? " (pasa)" : c.estado === "aviso" ? " (aviso)" : " (no pasa)"}</span>
            {c.detalle.length > 0 && (
              <ul className="mt-1 flex flex-col gap-0.5 text-xs text-ink-muted">
                {c.detalle.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </div>
        </li>
      ))}
    </ul>
  );

  if (fallan) {
    return (
      <section className="vidrio flex flex-col gap-3 p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-display text-xl font-semibold">Controles antes de emitir</h2>
          <p className="text-sm font-medium text-error">
            {fallan} {fallan === 1 ? "control no pasa: no se puede emitir" : "controles no pasan: no se puede emitir"}
          </p>
        </div>
        {items}
      </section>
    );
  }

  // Todo cuadra: una linea discreta que se abre si se quiere ver el detalle.
  return (
    <details className="group rounded-lg px-1 text-sm text-ink-muted">
      <summary className="cursor-pointer list-none py-1 hover:text-ink">
        <span className="text-valido">✓</span> Todo cuadra con Relbase ({lista.length} controles)
        {avisos > 0 && <span> · {avisos} {avisos === 1 ? "aviso" : "avisos"}</span>}
        <span className="ml-1 group-open:hidden">· ver detalle</span>
      </summary>
      <div className="mt-2 rounded-lg border border-line px-4 py-3 text-ink">{items}</div>
    </details>
  );
}

function Excluidas({ lista }: { lista: GuiaExcluida[] }) {
  return (
    <details className="rounded-lg border border-advertencia/50 px-3 py-2 text-sm">
      <summary className="cursor-pointer">
        {lista.length} {lista.length === 1 ? "guía queda fuera" : "guías quedan fuera"} ({pesos(lista.reduce((s, g) => s + g.neto, 0))})
      </summary>
      <ul className="mt-2 flex flex-col gap-1 text-ink-muted">
        {lista
          .sort((a, b) => a.folio - b.folio)
          .map((g) => (
            <li key={g.folio}>
              Nº {g.folio} · {g.centro} · {pesos(g.neto)} — {g.motivo}
            </li>
          ))}
      </ul>
    </details>
  );
}

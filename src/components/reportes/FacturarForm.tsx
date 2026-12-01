"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { armarFacturas } from "@/lib/facturacion/armar";
import type { GuiaDeReporte } from "@/lib/supabase/types";
import { pesos } from "@/lib/util/formato";
import {
  emitirSiguienteFacturaAction,
  prepararFacturasAction,
  revisarFacturaAction,
} from "@/app/(panel)/reportes/facturar/[id]/actions";

/** Factura de este reporte ya emitida o por revisar. */
export interface FacturaHecha {
  id: string;
  nombre: string;
  parte: number;
  guias: number;
  neto: number;
  estado: "emitida" | "emitiendo" | "incierta";
  folio: number | null;
  mensaje: string | null;
  /** Estado ante el SII, leido en Relbase. */
  sii: string | null;
  /** Emitida que no calza con Relbase, rechazada por el SII o sin comprobar. */
  problema: string | null;
}

const IVA = 0.19;
const fechaCorta = (iso: string) => iso.split("-").reverse().slice(0, 2).join("-");

type Avance = { nombre: string; texto: string; tipo: "ok" | "error" };

export function FacturarForm(props: {
  reporteId: string;
  periodoInicial: string;
  plantilla: string;
  maxReferencias: number;
  diasVencimiento: number;
  guias: GuiaDeReporte[];
  nombresIniciales: Record<string, string>;
  partesUsadas: Record<string, number>;
  hechas: FacturaHecha[];
  hayPropuestas: boolean;
  /** Algun control no pasa: no se puede emitir. */
  bloqueado: boolean;
}) {
  const router = useRouter();
  const [periodo, setPeriodo] = useState(props.periodoInicial);
  const [nombres, setNombres] = useState(props.nombresIniciales);
  const [confirmado, setConfirmado] = useState(false);
  const [emitiendo, setEmitiendo] = useState(false);
  const [fase, setFase] = useState<"revisando" | "emitiendo">("revisando");
  const [avance, setAvance] = useState<Avance[]>([]);
  const [aviso, setAviso] = useState<string | null>(null);

  const facturas = useMemo(
    () =>
      armarFacturas(props.guias, {
        plantilla: props.plantilla,
        periodo,
        maxReferencias: props.maxReferencias,
        nombres,
        partesUsadas: props.partesUsadas,
      }),
    [props.guias, props.plantilla, props.maxReferencias, props.partesUsadas, periodo, nombres]
  );
  const totalNeto = facturas.reduce((s, f) => s + f.neto, 0);
  const porRevisar = props.hechas.filter((h) => h.estado !== "emitida" || h.problema);
  const nombresRepetidos = useMemo(() => {
    const centroDe = new Map<string, string>();
    const repetidos = new Set<string>();
    for (const f of facturas) {
      const otro = centroDe.get(f.nombreFactura);
      if (otro && otro !== f.centro) repetidos.add(f.nombreFactura);
      centroDe.set(f.nombreFactura, f.centro);
    }
    return [...repetidos];
  }, [facturas]);
  const puedeEmitir = !props.bloqueado && porRevisar.length === 0 && nombresRepetidos.length === 0;

  async function emitir() {
    setEmitiendo(true);
    setAviso(null);
    setAvance([]);
    setFase("revisando");
    try {
      const preparado = await prepararFacturasAction(props.reporteId, {
        periodo,
        nombres,
        esperado: { facturas: facturas.length, neto: totalNeto, folios: facturas.flatMap((f) => f.guias.map((g) => g.folio)) },
      });
      if (preparado.status === "error") {
        setAviso(preparado.mensaje);
        return;
      }
      setFase("emitiendo");
      for (let vuelta = 0; vuelta < 200; vuelta++) {
        const r = await emitirSiguienteFacturaAction(props.reporteId);
        if (r.status === "listo") break;
        if (r.status === "error") {
          setAviso(r.mensaje);
          break;
        }
        if (r.status === "emitida") setAvance((a) => [...a, { nombre: r.nombre, texto: `Factura Nº ${r.folio}`, tipo: "ok" }]);
        if (r.status === "rechazada") setAvance((a) => [...a, { nombre: r.nombre, texto: `Relbase la rechazó, no se emitió: ${r.mensaje}`, tipo: "error" }]);
        if (r.status === "diferencias") {
          setAvance((a) => [...a, { nombre: r.nombre, texto: `Factura Nº ${r.folio} ${r.mensaje}`, tipo: "error" }]);
          setAviso("Se detuvo la emisión. Revisa esa factura en Relbase antes de seguir.");
          break;
        }
        if (r.status === "incierta") {
          setAvance((a) => [...a, { nombre: r.nombre, texto: `Sin respuesta clara de Relbase: ${r.mensaje}`, tipo: "error" }]);
          setAviso("Se detuvo la emisión: una factura pudo quedar emitida. Usa «Revisar en Relbase» antes de seguir.");
          break;
        }
      }
    } catch {
      setAviso("Se perdió la respuesta del servidor. Recarga la página: lo emitido quedó anotado y no se repetirá.");
    } finally {
      setEmitiendo(false);
      setConfirmado(false);
      router.refresh();
    }
  }

  async function revisar(id: string) {
    setAviso(null);
    const r = await revisarFacturaAction(id);
    if (r.status === "error") setAviso(r.mensaje);
    else if (r.status === "emitida" && r.diferencias.length) setAviso(`Factura Nº ${r.folio}: no calza con lo enviado (${r.diferencias.join("; ")}). Revísala en Relbase.`);
    else if (r.status === "emitida") setAviso(`Factura Nº ${r.folio}: está en Relbase y calza con lo enviado.`);
    else setAviso("No quedó emitida en Relbase. Volvió a la lista para emitirla.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      {props.hechas.length > 0 && (
        <section className="vidrio flex flex-col gap-3 p-5">
          <h2 className="font-display text-xl font-semibold">Facturas de este reporte</h2>
          <ul className="divide-y divide-line rounded-lg border border-line text-sm">
            {props.hechas.map((h) => (
              <li key={h.id} className="flex flex-wrap items-baseline gap-3 px-3 py-2">
                <span className="flex-1">
                  {h.nombre}
                  {h.parte > 1 ? ` (parte ${h.parte})` : ""}
                  <span className="text-ink-muted"> · {h.guias} guías</span>
                </span>
                <span className="w-32 text-right tabular-nums">{pesos(h.neto)}</span>
                {h.estado === "emitida" && (
                  <span className={`text-xs ${h.problema ? "text-error" : "text-ink-muted"}`}>{h.problema ?? (h.sii ? `SII: ${h.sii}` : "")}</span>
                )}
                {h.estado === "emitida" && !h.problema ? (
                  <a href={`/api/facturas/pdf?id=${h.id}`} target="_blank" rel="noreferrer" className="w-36 text-right font-medium text-teal hover:underline">
                    Nº {h.folio} · PDF
                  </a>
                ) : h.estado === "emitida" ? (
                  <button type="button" onClick={() => revisar(h.id)} disabled={emitiendo} className="w-36 text-right font-medium text-error hover:underline">
                    Nº {h.folio} · Comprobar
                  </button>
                ) : (
                  <button type="button" onClick={() => revisar(h.id)} disabled={emitiendo} className="w-36 text-right font-medium text-advertencia hover:underline">
                    Revisar en Relbase
                  </button>
                )}
              </li>
            ))}
          </ul>
          {porRevisar.length > 0 && (
            <p className="text-sm text-ink-muted">
              No se puede emitir más hasta resolver estas facturas. «Revisar en Relbase» busca una factura con las mismas guías: si existe la anota; si no, la deja lista para emitir de nuevo.
            </p>
          )}
        </section>
      )}

      {props.hayPropuestas || facturas.length > 0 ? (
        <section className="vidrio flex flex-col gap-4 p-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <h2 className="font-display text-xl font-semibold">
              {facturas.length} {facturas.length === 1 ? "factura por emitir" : "facturas por emitir"}
            </h2>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-ink-muted">Período en el texto</span>
              <input
                value={periodo}
                onChange={(e) => setPeriodo(e.target.value.toUpperCase())}
                disabled={emitiendo}
                maxLength={40}
                className="rounded-lg border border-line bg-surface px-3 py-1.5"
              />
            </label>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-sm">
              <thead className="text-left text-xs text-ink-muted">
                <tr>
                  <th className="py-2 font-normal">Centro en la factura</th>
                  <th className="py-2 font-normal">Guías</th>
                  <th className="py-2 pl-3 text-right font-normal">Neto</th>
                  <th className="py-2 pl-3 text-right font-normal">IVA</th>
                  <th className="py-2 pl-3 text-right font-normal">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {facturas.map((f) => {
                  const iva = Math.round(f.neto * IVA);
                  const primera = f.parte === (props.partesUsadas[f.centro] ?? 0) + 1;
                  return (
                    <tr key={`${f.centro}-${f.parte}`} className="align-top">
                      <td className="py-2 pr-3">
                        {primera ? (
                          <input
                            value={nombres[f.centro] ?? f.centro}
                            onChange={(e) => setNombres((n) => ({ ...n, [f.centro]: e.target.value.toUpperCase() }))}
                            disabled={emitiendo}
                            maxLength={60}
                            aria-label={`Nombre en la factura de ${f.centro}`}
                            className="w-full rounded-md border border-line bg-surface px-2 py-1"
                          />
                        ) : (
                          <span className="px-2">{f.nombreFactura}</span>
                        )}
                        {f.partes > 1 && <span className="ml-2 text-xs text-advertencia">parte {f.parte} de {f.partes} (máx. {props.maxReferencias} guías)</span>}
                        <p className="mt-1 px-2 text-xs text-ink-muted">{f.glosa}</p>
                      </td>
                      <td className="py-2 pr-3 text-xs text-ink-muted">
                        <span className="text-sm text-ink">{f.guias.length}</span>
                        <p className="max-w-56">{f.guias.map((g) => `${g.folio} (${fechaCorta(g.fecha)})`).join(", ")}</p>
                      </td>
                      <td className="py-2 pl-3 text-right tabular-nums">{pesos(f.neto)}</td>
                      <td className="py-2 pl-3 text-right tabular-nums text-ink-muted">{pesos(iva)}</td>
                      <td className="py-2 pl-3 text-right tabular-nums">{pesos(f.neto + iva)}</td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t border-line font-medium">
                  <td className="py-2" colSpan={2}>Total</td>
                  <td className="py-2 pl-3 text-right tabular-nums">{pesos(totalNeto)}</td>
                  <td className="py-2 pl-3 text-right tabular-nums text-ink-muted">{pesos(facturas.reduce((s, f) => s + Math.round(f.neto * IVA), 0))}</td>
                  <td className="py-2 pl-3 text-right tabular-nums">{pesos(facturas.reduce((s, f) => s + f.neto + Math.round(f.neto * IVA), 0))}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-xs text-ink-muted">
            Fecha de hoy, vencimiento a {props.diasVencimiento} días. Relbase calcula el IVA final. Los nombres que cambies se recuerdan.
          </p>

          {nombresRepetidos.length > 0 && (
            <p role="alert" className="text-sm text-error">
              Dos centros quedaron con el mismo nombre en la factura ({nombresRepetidos.join(", ")}). Cambia uno.
            </p>
          )}
          {props.bloqueado && (
            <p role="alert" className="text-sm text-error">
              No se puede emitir: hay controles que no pasan (arriba está el detalle).
            </p>
          )}

          <div className="flex flex-col gap-3 border-t border-line pt-4">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={confirmado} onChange={(e) => setConfirmado(e.target.checked)} disabled={emitiendo || !puedeEmitir} className="mt-1" />
              <span>
                Revisé los montos. Entiendo que se emitirán {facturas.length} {facturas.length === 1 ? "factura" : "facturas"} ante el SII por {pesos(totalNeto)} neto
                y que no se pueden deshacer.
              </span>
            </label>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={emitir}
                disabled={!confirmado || emitiendo || !puedeEmitir || facturas.length === 0 || !periodo.trim()}
                className="rounded-lg bg-teal px-5 py-2.5 text-sm font-semibold text-on-accent transition-colors hover:bg-teal-strong disabled:cursor-not-allowed disabled:opacity-50"
              >
                {emitiendo ? (fase === "revisando" ? "Revisando en Relbase…" : "Emitiendo…") : `Emitir ${facturas.length} ${facturas.length === 1 ? "factura" : "facturas"}`}
              </button>
            </div>
          </div>
        </section>
      ) : (
        <p className="vidrio p-6 text-sm text-ink-muted">No quedan guías por facturar en este reporte.</p>
      )}

      {(avance.length > 0 || aviso) && (
        <section role="status" className="vidrio flex flex-col gap-2 p-5 text-sm">
          {avance.map((a, i) => (
            <p key={i} className={a.tipo === "ok" ? "" : "text-advertencia"}>
              <span className="font-medium">{a.nombre}:</span> {a.texto}
            </p>
          ))}
          {aviso && <p className="font-medium">{aviso}</p>}
        </section>
      )}
    </div>
  );
}

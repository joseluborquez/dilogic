import { obtenerUsuario } from "@/lib/auth/sesion";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { obtenerPdfUrlDte } from "@/lib/relbase/client";

/** PDF de una factura emitida desde la app: se pide a Relbase al hacer click (la URL firmada dura ~1 h). Solo administradores. */
export async function GET(request: Request) {
  const usuario = await obtenerUsuario();
  if (!usuario || usuario.estado !== "activo" || usuario.rol !== "admin") return new Response("Solo administradores.", { status: 401 });

  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response("Factura inválida.", { status: 400 });
  const { data } = await getSupabaseServiceClient().from("facturas").select("dte_id").eq("id", id).maybeSingle();
  if (!data?.dte_id) return new Response("Esa factura no está emitida.", { status: 404 });

  const url = await obtenerPdfUrlDte(Number(data.dte_id), { intentos: 3 }).catch(() => null);
  if (!url) {
    return new Response("Relbase todavía no tiene listo el PDF. Intenta de nuevo en un minuto.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  return Response.redirect(url, 302);
}

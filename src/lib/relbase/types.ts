export interface RelbaseProducto {
  id: number;
  name: string;
  code: string | null;
  company_id: number;
  business_id: number;
  // Nota corta de unidad/empaque (ej. "1 lt. Bot."), distinta de "name":
  // confirmado 11-jul-2026 contra GET /productos?query=CERQ_AB_003.
  description: string | null;
  // Confirmado contra la respuesta real de GET /productos (09-jul-2026).
  [key: string]: unknown;
}

export interface RelbaseMeta {
  code: number;
  message: string;
  current_page: number;
  next_page: number;
  prev_page: number;
  total_pages: number;
  total_count: number;
}

export interface RelbaseProductosPage {
  data: { products: RelbaseProducto[] };
  meta: RelbaseMeta;
}

export interface RelbaseDteProducto {
  product_id: number;
  price: number;
  quantity: number;
  tax_affected: boolean;
  /** Descripcion propia de la linea (la usa el PRODUCTO GENERICO). */
  description?: string;
}

export interface RelbaseCrearDtePayload {
  type_document: 52;
  start_date: string; // dd-mm-yyyy
  end_date: string; // dd-mm-yyyy
  customer_id: number;
  ware_house_id: number;
  type_transfer: number; // confirmado: 6 = "Otros traslados no venta" (PRD 6.3)
  // Tipo de despacho (SII, Res. Ex. N° 100 de 2024, que modifica la N° 154 de
  // 2023): 1 = por cuenta del receptor del documento. Relbase lo exige en las
  // guias desde el 01-11-2026 (spec v2, campo type_dispatch).
  type_dispatch: number;
  // Comentario del documento: Relbase lo imprime en el PDF. Se usa para que
  // el tipo de despacho se lea en la guia impresa, que la plantilla de
  // Relbase no muestra aunque viaje en el XML (<TipoDespacho>).
  comment?: string;
  // Direccion PRINCIPAL del documento (schema oficial: api.relbase.cl/api/v1/docs.json, igual en v2,
  // confirmado 11-jul-2026 contra un DTE real donde estos 3 campos vienen
  // poblados). Es la que valida el mensaje de error "Address Debe ingresar
  // direccion". No usar ademas dispatch_address/dispatch_city_id/
  // dispatch_commune_id: son un campo aparte y opcional que Relbase imprime
  // en el PDF como una linea extra "Transporte: Despachar a ..." que no
  // aparece en las guias creadas a mano (confirmado 11-jul-2026, folio 39424).
  address: string;
  city_id: number;
  commune_id: number;
  // Centro de cultivo / referencia del despacho (confirmado contra guias
  // reales 09-jul-2026: es el unico dato que varia por corrida).
  contact: string;
  products: RelbaseDteProducto[];
  // Solo la guia manual (paso 4) usa estos: forma de pago del cliente,
  // direccion de despacho distinta de la principal ("Despachar a ..." en el
  // PDF) y datos de transporte, o la marca de que no se tienen.
  type_payment_id?: number;
  dispatch_address?: string;
  dispatch_city_id?: number;
  dispatch_commune_id?: number;
  number_plate?: string;
  shipper_rut?: string;
  driver_rut?: string;
  driver_name?: string;
  number_plate_unavailable?: boolean;
  shipper_rut_unavailable?: boolean;
  driver_rut_unavailable?: boolean;
  driver_name_unavailable?: boolean;
  // Obligatorios desde el 01-11-2026 (ver relbase/traslado.ts).
  trailer_plate?: string;
  trailer_plate_status?: "with_trailer_plate" | "no_trailer" | "trailer_plate_unknown";
  departure_date?: string; // AAAA-MM-DD
  departure_time?: string; // HH:MM:SS
  arrival_date?: string; // AAAA-MM-DD
}

/** Id de Relbase (GET /referencias) para referenciar una guia de despacho (codigo SII 52). */
export const REFERENCIA_GUIA_DESPACHO = 20;

/**
 * Factura electronica (type_document: 33), como las que Hugo emite a mano:
 * una linea por el neto del centro y cada guia como referencia.
 */
export interface RelbaseCrearFacturaPayload {
  type_document: 33;
  start_date: string; // dd-mm-yyyy
  end_date: string; // dd-mm-yyyy (vencimiento)
  customer_id: number;
  address: string;
  city_id: number;
  commune_id: number;
  type_payment_id: number;
  seller_id?: number;
  ware_house_id: number;
  comment: string;
  products: RelbaseDteProducto[];
  references: { reference_id: number; folio_ref: string; date_ref: string; rut_otr?: string }[];
}

/** Referencia tal como viene en GET /dtes/{id}. */
export interface RelbaseDteReferencia {
  code_ref: number | string | null;
  tpo_doc_ref_id: number | null;
  folio_ref: string | null;
  date_ref: string | null;
}

/** Cliente de Relbase (GET /clientes/{id}); solo los campos que usa la app. */
export interface RelbaseCliente {
  id: number;
  rut: string;
  name: string;
  name_fantasy: string | null;
  address: string | null;
  city_id: number | null;
  commune_id: number | null;
  type_payment_id: number | null;
  [key: string]: unknown;
}

/** Direccion de despacho de un cliente (GET /clientes/{id}/direcciones). */
export interface RelbaseDireccionCliente {
  id: number;
  address: string;
  city_id: number | null;
  commune_id: number | null;
  [key: string]: unknown;
}

export interface RelbaseFormaPago {
  id: number;
  name: string;
  enabled: boolean;
}

export interface RelbaseCrearDteResponse {
  id: number;
  folio: number | string;
  [key: string]: unknown;
}

/** Guia tal como viene en GET /dtes (listado): sin productos. */
export interface RelbaseDteResumen {
  id: number;
  folio: number;
  start_date: string; // yyyy-mm-dd
  /** Estado ante el SII: "accepted", "cancel" (anulada) y otros intermedios. */
  sii_status: string | null;
  amount_neto: number;
  amount_total: number;
  customer_id: number | null;
  contact: string | null;
  type_transfer: number | null;
}

/** Linea de producto de un DTE (GET /dtes/{id}). */
export interface RelbaseDteLinea {
  product_id: number;
  code: string | null;
  name: string | null;
  price: number;
  quantity: number;
  discount: number | null;
  /** Unidad de venta ("KG", "UN"...). */
  unit_item?: string | null;
}

export interface RelbaseDteDetalle {
  id: number;
  folio: number | string;
  // URL firmada de S3, expira ~1h (confirmado 11-jul-2026): descargar de
  // inmediato, no persistir esta URL tal cual.
  pdf_file: { url: string } | null;
  products?: RelbaseDteLinea[];
  [key: string]: unknown;
}

/**
 * Registro de referencia de Relbase (cliente, bodega, ciudad, comuna). Solo se
 * asume el `id`: el resto de los campos varia por endpoint y se lee de forma
 * tolerante (ver etiquetaReferencia en lib/empresas/referencias.ts).
 */
export interface RelbaseReferencia {
  id: number;
  [key: string]: unknown;
}

export interface RelbaseTipoTraslado {
  id: number;
  name: string;
}

export interface RelbaseTiposTrasladoResponse {
  data: { type_transfers: RelbaseTipoTraslado[] };
  meta: { code: number; message: string };
}

/** Confirmado 09-jul-2026 via GET /dtes/guias/tipos_traslado (PRD 6.3). */
export const TYPE_TRANSFER_OTROS_TRASLADOS_NO_VENTA = 6;

/**
 * Despacho por cuenta del receptor del documento (spec v2: 1 receptor, 2
 * emisor a instalaciones del cliente, 3 emisor a otras instalaciones).
 * Definido por Dilogic el 24-oct-2026 para todas sus guias.
 */
export const TYPE_DISPATCH_POR_CUENTA_DEL_RECEPTOR = 1;

/** Texto que acompana a TYPE_DISPATCH_POR_CUENTA_DEL_RECEPTOR en el PDF. */
export const COMENTARIO_TIPO_DESPACHO = "Tipo de despacho: Por cuenta del receptor del documento";

/** Tipos de despacho del SII (spec v2, obligatorio en guias desde el 01-11-2026). */
export const TIPOS_DESPACHO: Record<1 | 2 | 3, string> = {
  1: "Por cuenta del receptor del documento",
  2: "Por cuenta del emisor a instalaciones del cliente",
  3: "Por cuenta del emisor a otras instalaciones",
};

export class RelbaseApiError extends Error {
  /** v2: espera sugerida por el header Retry-After de un 429 (acotada). */
  retryAfterMs?: number;

  constructor(
    message: string,
    public status: number,
    public body: unknown
  ) {
    super(message);
    this.name = "RelbaseApiError";
  }
}

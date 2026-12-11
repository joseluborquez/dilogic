import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { getDocumentProxy } from "unpdf";

/**
 * Copia cedible de una guia de despacho.
 *
 * Hasta el 09-12-2026 el PDF que Relbase entrega por la API traia el original
 * y, a continuacion, la copia cedible (las mismas hojas, con el acuse de
 * recibo de la Ley 19.983 y "CEDIBLE CON SU FACTURA" en la ultima). Desde el
 * 11-12-2026 la API entrega solo el original, aunque la web de Relbase sigue
 * imprimiendo ambas. La app arma la copia igual que Relbase (modelo: folio
 * 41404). Si el PDF ya trae la cedible, se deja tal cual.
 */

const LEYENDA = "CEDIBLE CON SU FACTURA";
const TIMBRE = "Timbre Electrónico S.I.I.";

interface Texto {
  str: string;
  transform: number[];
}

async function textosPorPagina(pdf: Uint8Array): Promise<Texto[][]> {
  // pdfjs se queda con el buffer: se le pasa una copia.
  const doc = await getDocumentProxy(pdf.slice());
  const paginas: Texto[][] = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const { items } = await (await doc.getPage(n)).getTextContent();
    paginas.push((items as Texto[]).filter((i) => typeof i.str === "string"));
  }
  return paginas;
}

export async function agregarCopiaCedible(original: Uint8Array): Promise<Uint8Array> {
  const textos = await textosPorPagina(original);
  if (textos.some((p) => p.some((t) => t.str.includes(LEYENDA)))) return original;

  const ultima = textos.length - 1;
  const timbre = textos[ultima]?.find((t) => t.str.includes(TIMBRE));
  if (!timbre) {
    throw new Error("No se encontró el timbre en el PDF de Relbase: no se pudo armar la copia cedible.");
  }
  // Todo el bloque se ubica respecto de la linea "Timbre Electronico S.I.I.",
  // con las mismas distancias que el PDF de Relbase.
  const T = timbre.transform[5];

  const doc = await PDFDocument.load(original);
  const copias = await doc.copyPages(doc, doc.getPageIndices());
  copias.forEach((p) => doc.addPage(p));
  const hoja = copias[copias.length - 1];

  const normal = await doc.embedFont(StandardFonts.Helvetica);
  const negrita = await doc.embedFont(StandardFonts.HelveticaBold);
  const negro = rgb(0, 0, 0);

  hoja.drawRectangle({
    x: 316.8,
    y: T - 21.9,
    width: 255,
    height: 93,
    borderColor: rgb(0.45, 0.45, 0.45),
    borderWidth: 0.75,
  });
  const etiqueta = (texto: string, x: number, dy: number) =>
    hoja.drawText(texto, { x, y: T + dy, size: 8, font: negrita, color: negro });
  etiqueta("Nombre:", 323.5, 56.5);
  etiqueta("RUT:", 323.5, 37);
  etiqueta("Fecha:", 451, 37);
  etiqueta("Recinto:", 323.5, 17.5);
  etiqueta("Firma:", 451, 17.5);

  [
    "El acuse de recibo que se declara en este acto, de acuerdo a lo dispuesto en",
    "la letra b) del Art. 4°, y la letra c) del Art. 5° de la Ley 19.983, acredita que la",
    "entrega de mercaderías o servicio(s) prestado(s) ha(n) sido recibido(s).",
  ].forEach((linea, i) =>
    hoja.drawText(linea, { x: 323.5, y: T - 1.1 - 8.1 * i, size: 7, font: normal, color: negro })
  );

  const anchoLeyenda = negrita.widthOfTextAtSize(LEYENDA, 9);
  hoja.drawText(LEYENDA, { x: 569.6 - anchoLeyenda, y: T - 36.8, size: 9, font: negrita, color: negro });

  return doc.save();
}

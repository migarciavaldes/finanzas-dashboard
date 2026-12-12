/**
 * xlsx.js — Lectura de .xlsx con SheetJS (lib/xlsx.full.min.js, incluido en
 * el proyecto: sin peticiones a terceros en tiempo de ejecucion).
 *
 * API (igual que la implementacion anterior, para no tocar el resto):
 *   await readSheetRows(arrayBuffer, 'Informe BBVA')
 *     -> [[{t:'s'|'n', v}, ...], ...]   (t='s' texto, t='n' numero, v crudo)
 */

'use strict';

export async function readSheetRows(arrayBuffer, sheetName = null) {
  const XLSX = globalThis.XLSX;
  if (!XLSX) {
    throw new Error("SheetJS no esta cargado: falta lib/xlsx.full.min.js");
  }
  const workbook = XLSX.read(new Uint8Array(arrayBuffer), { type: 'array', cellDates: false });

  let name = sheetName;
  if (name && !workbook.SheetNames.includes(name)) {
    throw new Error(`No se encontro la hoja '${name}'. Hojas: ${workbook.SheetNames.join(', ')}`);
  }
  if (!name) name = workbook.SheetNames[0];
  if (!name) throw new Error('El fichero no tiene hojas.');

  const sheet = workbook.Sheets[name];
  if (!sheet) throw new Error(`No se pudo leer la hoja '${name}'.`);

  // Filas crudas: numeros como numero (fechas seriales incluidas, que
  // parseBBVARows convierte con excelSerialToISO) y texto como texto.
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
  return rows.map((row) =>
    (row || []).map((value) =>
      typeof value === 'number'
        ? { t: 'n', v: value }
        : { t: 's', v: value == null ? '' : String(value) }
    )
  );
}

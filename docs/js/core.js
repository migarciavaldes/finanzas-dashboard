/**
 * core.js — Logica pura de la aplicacion (sin DOM): normalizacion, parseo de
 * fechas/importes espanoles, validacion de cadena de saldos, huellas de
 * deduplicacion, parsers BBVA y CaixaBank, categorizacion por reglas,
 * traspasos internos y analitica (KPIs, series).
 *
 * Puerto del MVP en Python (db.py, importers/, categorizer.py, transfers.py,
 * analytics.py). Sin dependencias externas; testeado con node --test.
 */

'use strict';

// ---------------------------------------------------------------------------
// Normalizacion de texto
// ---------------------------------------------------------------------------

export function normalizeText(value) {
  let text = String(value ?? '');
  // "?" entre letras suele ser una ENE rota: A?O -> ANO.
  text = text.replace(/([A-Za-z])\?(?=[A-Za-z])/g, '$1N');
  text = text.replace(/\?/g, ' ');
  // Quita tildes (NFKD + eliminar diacriticos).
  text = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  text = text.toUpperCase();
  return text.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Fechas e importes en formato espanol
// ---------------------------------------------------------------------------

/** Parsea dd/mm/aaaa (tambien dd-mm-aaaa, dd/mm/yy e ISO). Devuelve ISO o null. */
export function parseDateEs(value) {
  if (value == null) return null;
  if (value instanceof Date) return toISODate(value);
  const text = String(value).trim();
  if (!text) return null;
  let m = text.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    let [, d, mo, y] = m;
    if (y.length === 2) y = '20' + y;
    const date = new Date(Date.UTC(+y, +mo - 1, +d));
    if (date.getUTCFullYear() === +y && date.getUTCMonth() === +mo - 1 && date.getUTCDate() === +d) {
      return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
    return null;
  }
  m = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

export function toISODate(date) {
  return date.toISOString().slice(0, 10);
}

/** Excel serial (1900) -> 'YYYY-MM-DD'. */
export function excelSerialToISO(serial) {
  const n = Number(serial);
  if (!isFinite(n) || n < 1 || n > 60000) return null;
  const ms = Math.round((n - 25569) * 86400 * 1000);
  return toISODate(new Date(ms));
}

/** Parsea '1.234,56', '-79.53', '(1.23)', '14.998,15EUR'. Lanza si es invalido. */
export function parseAmountEs(value) {
  if (value == null || value === '') throw new Error('Importe vacio');
  if (typeof value === 'number') return value;
  let text = String(value).replace(/[€]|EUR/gi, '').trim();
  if (!text) throw new Error('Importe vacio');
  let negative = /^[-(]/.test(text);
  text = text.replace(/^[-+(]+|[-)+]+$/g, '');
  if (text.includes(',')) {
    text = text.replace(/\./g, '').replace(',', '.');
  } else {
    text = text.replace(/,/g, '');
  }
  const result = parseFloat(text);
  if (!isFinite(result)) throw new Error('Importe ilegible: ' + value);
  return negative ? -result : result;
}

export function parseBalanceWithSuffix(value) {
  return parseAmountEs(String(value ?? '').replace(/EUR/gi, '').trim());
}

// ---------------------------------------------------------------------------
// Validacion de cadena de saldos
// ---------------------------------------------------------------------------

export const BALANCE_TOLERANCE = 0.02;

/**
 * Comprueba saldo[i+1] + importe[i] = saldo[i] en orden cronologico.
 * Los ficheros llegan del mas reciente al mas antiguo (tambien dentro del
 * mismo dia): se invierte la lista y se estabiliza por fecha.
 */
export function validateBalanceChain(txs, firstBalanceExpected = null) {
  const warnings = [];
  const withBalance = txs.filter((t) => t.balance != null);
  const ordered = [...withBalance].reverse();
  ordered.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (!ordered.length) return warnings;

  if (firstBalanceExpected != null) {
    const newest = ordered[ordered.length - 1];
    if (Math.abs(newest.balance - firstBalanceExpected) > BALANCE_TOLERANCE) {
      warnings.push(
        `El saldo mas reciente (${fmtEur(newest.balance)} del ${fmtDateEs(newest.date)}) no ` +
        `coincide con el 'Saldo disponible' de la cabecera (${fmtEur(firstBalanceExpected)}). ` +
        `Puede faltar el movimiento mas nuevo.`);
    }
  }
  for (let i = 0; i < ordered.length - 1; i++) {
    const prev = ordered[i];
    const next = ordered[i + 1];
    if (prev.date === next.date) continue; // orden intradia no fiable
    const expected = prev.balance + next.amount;
    if (Math.abs(expected - next.balance) > BALANCE_TOLERANCE) {
      warnings.push(
        `Salto de saldo el ${fmtDateEs(next.date)}: se esperaba ${fmtEur(expected)} tras ` +
        `'${next.concept || next.detail}' (${signEur(next.amount)}) pero el extracto indica ` +
        `${fmtEur(next.balance)}. Posible movimiento que falta.`);
    }
  }
  return warnings;
}

/**
 * Normalizacion para el motor de reglas: como normalizeText pero ademas sin
 * digitos ni signos (solo letras, espacios y el comodin '*'). Se aplica por
 * igual al patron y al texto buscado.
 */
export function normalizeRuleText(value) {
  let text = normalizeText(value);
  text = text.replace(/\d+/g, ' ');
  text = text.replace(/[^A-Z*]+/g, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

export function fmtEur(value) {
  return value.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
}
export function signEur(value) {
  return (value >= 0 ? '+' : '') + value.toFixed(2);
}
export function fmtDateEs(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

// ---------------------------------------------------------------------------
// Huellas de deduplicacion
// ---------------------------------------------------------------------------

/** FNV-1a de 32 bits en hex (huella corta y sincrona). */
function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Asigna huellas contando ocurrencias de movimientos identicos en el fichero:
 * cuenta + fecha + concepto (+ detalle) + importe + saldo + n. de ocurrencia.
 * Movimientos identicos legitimos del mismo dia se conservan por el contador.
 */
export function assignFingerprints(accountId, txs) {
  const counts = new Map();
  for (const tx of txs) {
    const key = [
      tx.date, (tx.concept || '').trim().toUpperCase(), (tx.detail || '').trim().toUpperCase(),
      tx.amount.toFixed(2), tx.balance == null ? '' : tx.balance.toFixed(2),
    ].join('|');
    const occurrence = (counts.get(key) || 0) + 1;
    counts.set(key, occurrence);
    tx.occurrence = occurrence;
    tx.fingerprint = fnv1a(
      [accountId, tx.date, (tx.concept || '').trim().toUpperCase(),
       (tx.detail || '').trim().toUpperCase(), tx.amount.toFixed(2),
       tx.balance == null ? '' : tx.balance.toFixed(2), String(occurrence)].join('|'));
  }
  return txs;
}

// ---------------------------------------------------------------------------
// Importador BBVA (Excel 'Informe BBVA')
// ---------------------------------------------------------------------------

export const CARD_CHARGE_CONCEPT = 'RECIBO TARJETA CREDITO';

/**
 * Parsea un Excel BBVA. `rows` son las filas de la hoja 'Informe BBVA'
 * (de js/xlsx.js). Devuelve {txs, meta, warnings}.
 */
export function parseBBVARows(rows, columnMapping = {}) {
  const norm = (s) => normalizeText(s);
  // 1) Busca la fila de cabecera: la que contiene 'Fecha valor'.
  let headerRow = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].some((cell) => norm(cellText(cell)) === 'FECHA VALOR')) { headerRow = i; break; }
  }
  if (headerRow < 0) {
    throw new Error("No se encontro la cabecera: ninguna fila contiene 'Fecha valor'. " +
      'Comprueba que el fichero es un informe de movimientos de BBVA.');
  }

  // 2) Nombres de columna, resolviendo el duplicado 'Divisa' -> 'Divisa_saldo'.
  const header = rows[headerRow].map((cell) => norm(cellText(cell)));
  const seen = new Map();
  const columns = header.map((name, idx) => {
    if (!name) name = `COL_${idx}`;
    const n = (seen.get(name) || 0) + 1;
    seen.set(name, n);
    return n > 1 ? `${name}_${n - 1}` : name;
  });
  const divisaDup = columns.indexOf('DIVISA_1');
  if (divisaDup >= 0) columns[divisaDup] = 'DIVISA_SALDO';
  for (const [canonical, custom] of Object.entries(columnMapping || {})) {
    if (custom) {
      const idx = columns.indexOf(norm(custom));
      if (idx >= 0) columns[idx] = canonical;
    }
  }

  const required = ['FECHA', 'IMPORTE'];
  const missing = required.filter((c) => !columns.includes(c));
  if (missing.length) {
    throw new Error('Faltan columnas obligatorias en la cabecera: ' + missing.join(', ') +
      '. Columnas encontradas: ' + columns.filter(Boolean).join(', '));
  }

  const cellAt = (row, name) => {
    const idx = columns.indexOf(name);
    return idx >= 0 && idx < row.length ? row[idx] : null;
  };

  // 3) Filas de datos (ignora las de titulo, ya descartadas por la cabecera).
  const txs = [];
  const warnings = [];
  for (let pos = headerRow + 1; pos < rows.length; pos++) {
    const row = rows[pos];
    if (!row || row.every((c) => cellText(c) === '')) continue;
    let date = parseDateEs(cellText(cellAt(row, 'FECHA')));
    if (!date && cellAt(row, 'FECHA') && cellAt(row, 'FECHA').t === 'n') {
      date = excelSerialToISO(cellAt(row, 'FECHA').v);
    }
    if (!date) {
      const importeCell = cellAt(row, 'IMPORTE');
      if (importeCell && String(cellText(importeCell)).trim() !== '') {
        warnings.push(`Fila ${pos + 1}: tiene importe pero fecha ilegible; se ha ignorado.`);
      }
      continue;
    }
    let amount;
    try {
      amount = parseAmountEs(cellText(cellAt(row, 'IMPORTE')));
    } catch {
      warnings.push(`Fila ${pos + 1}: importe ilegible, se ha ignorado.`);
      continue;
    }
    let balance = null;
    const dispCell = cellAt(row, 'DISPONIBLE');
    if (dispCell && String(cellText(dispCell)).trim() !== '') {
      try { balance = parseAmountEs(cellText(dispCell)); }
      catch { warnings.push(`Fila ${pos + 1}: saldo 'Disponible' ilegible.`); }
    }
    const concept = cellText(cellAt(row, 'CONCEPTO')) || '';
    const movement = cellText(cellAt(row, 'MOVIMIENTO')) || '';
    const observ = cellText(cellAt(row, 'OBSERVACIONES')) || '';
    let valueDate = parseDateEs(cellText(cellAt(row, 'FECHA VALOR')));
    if (!valueDate && cellAt(row, 'FECHA VALOR') && cellAt(row, 'FECHA VALOR').t === 'n') {
      valueDate = excelSerialToISO(cellAt(row, 'FECHA VALOR').v);
    }
    const detail = [movement, observ].filter(Boolean).join(' | ');
    txs.push({
      date, valueDate, concept, detail, amount, balance,
      category: null, subcategory: null, isFixed: null,
      isInternal: false, isPaired: false,
      isCardCharge: normalizeText(concept).startsWith(CARD_CHARGE_CONCEPT),
    });
    const divisaSaldo = cellText(cellAt(row, 'DIVISA_SALDO')) || '';
    if (divisaSaldo && !['EUR', 'EURO', 'EUROS'].includes(norm(divisaSaldo))) {
      warnings.push(`Fila ${pos + 1}: divisa inesperada '${divisaSaldo}'.`);
    }
  }
  if (!txs.length) throw new Error('No se encontro ningun movimiento bajo la cabecera.');
  sortTxs(txs);
  return {
    txs, warnings,
    meta: { banco: 'BBVA', filasLeidas: txs.length, rango: [txs[0].date, txs[txs.length - 1].date] },
  };
}

function cellText(cell) {
  if (cell == null) return '';
  if (cell.t === 'e') return '';
  return String(cell.v ?? '');
}

/** Ordena del mas antiguo al mas reciente (estable). */
export function sortTxs(txs) {
  return txs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Importador tarjeta BBVA (Excel 'Informe BBVA' sin saldo ni fecha valor)
// ---------------------------------------------------------------------------

export const CARD_RECEIPT_CONCEPT = 'RECIBO MES ANTERIOR';

/** Categorias que asigna BBVA en la tarjeta -> categoria propia sugerida.
 * El valor es el jsonId de la categoria propia (o su nombre en bases antiguas);
 * se resuelve con resolveBankCategory. Editable en Ajustes (IndexedDB); las
 * reglas del usuario tienen prioridad. 'No categorizable' y 'Pendiente de
 * categorizar gastos' no estan: van a la cola de pendientes. */
export const CARD_CATEGORY_MAP_DEFAULTS = {
  'Ocio': 'ocio',
  'Compras': 'compras',
  'Transporte': 'transporte',
  'Hogar': 'vivienda',
  'Viajes': 'viajes',
  'Salud y belleza': 'salud',
  'Efectivo y servicios bancarios': 'comisiones',
  'Asociaciones y organizaciones': 'regalos',
};

/** Resuelve el valor del mapa (jsonId o nombre) al nombre real de la categoria
 * existente. Devuelve null si no existe o si apunta a 'Por clasificar'. */
export function resolveBankCategory(bankCat, map, categories) {
  const target = map ? map[bankCat] : null;
  if (!target) return null;
  if (String(target) === 'por_clasificar' || normalizeText(target) === 'POR CLASIFICAR') return null;
  const cat = (categories || []).find((c) => c.name === target ||
    (c.jsonId && String(c.jsonId) === String(target)));
  return cat ? cat.name : null;
}

function cardHeaderNames(rows) {
  return rows.map((row) => row.map((c) => normalizeText(cellText(c))));
}

/** True si las filas corresponden al extracto de la tarjeta: cabecera con
 * 'Fecha' y 'Concepto' pero SIN 'Fecha valor' ni saldo. */
export function isBBVACardRows(rows) {
  for (const names of cardHeaderNames(rows)) {
    if (names.includes('FECHA') && names.includes('CONCEPTO') &&
        !names.includes('FECHA VALOR')) return true;
  }
  return false;
}

/**
 * Parsea el Excel de la tarjeta BBVA (hoja 'Informe BBVA'). Cabecera: la fila
 * con 'Fecha' y 'Concepto'. Columnas: Fecha, Concepto, Movimiento, Importe,
 * Divisa. 'Movimiento' es la categoria que asigna BBVA (categoria_banco).
 * Importe negativo = compra; positivo = abono (devolucion o pago de tarjeta).
 */
export function parseBBVACard(rows) {
  const headerRow = cardHeaderNames(rows).findIndex((names) =>
    names.includes('FECHA') && names.includes('CONCEPTO') && !names.includes('FECHA VALOR'));
  if (headerRow < 0) {
    throw new Error("No se encontro la cabecera de la tarjeta: ninguna fila contiene 'Fecha' y 'Concepto' (sin 'Fecha valor').");
  }
  const header = rows[headerRow].map((c) => normalizeText(cellText(c)));
  const col = (name) => header.indexOf(name);
  const missing = ['FECHA', 'CONCEPTO', 'IMPORTE'].filter((n) => col(n) < 0);
  if (missing.length) {
    throw new Error('Faltan columnas en la cabecera de la tarjeta: ' + missing.join(', '));
  }
  const cellAt = (row, name) => {
    const idx = col(name);
    return idx >= 0 && idx < row.length ? row[idx] : null;
  };

  const txs = [];
  const warnings = [];
  for (let pos = headerRow + 1; pos < rows.length; pos++) {
    const row = rows[pos];
    if (!row || row.every((c) => cellText(c) === '')) continue;
    let date = parseDateEs(cellText(cellAt(row, 'FECHA')));
    if (!date && cellAt(row, 'FECHA') && cellAt(row, 'FECHA').t === 'n') {
      date = excelSerialToISO(cellAt(row, 'FECHA').v);
    }
    if (!date) {
      const importeCell = cellAt(row, 'IMPORTE');
      if (importeCell && String(cellText(importeCell)).trim() !== '') {
        warnings.push(`Fila ${pos + 1}: tiene importe pero fecha ilegible; se ha ignorado.`);
      }
      continue;
    }
    let amount;
    try { amount = parseAmountEs(cellText(cellAt(row, 'IMPORTE'))); }
    catch { warnings.push(`Fila ${pos + 1}: importe ilegible, se ha ignorado.`); continue; }
    const concept = cellText(cellAt(row, 'CONCEPTO')) || '';
    const catBanco = (cellText(cellAt(row, 'MOVIMIENTO')) || '').trim();
    const divisa = cellText(cellAt(row, 'DIVISA'));
    if (divisa && !['EUR', 'EURO', 'EUROS'].includes(normalizeText(divisa))) {
      warnings.push(`Fila ${pos + 1}: divisa inesperada '${divisa}'.`);
    }
    const isReceipt = normalizeText(concept) === CARD_RECEIPT_CONCEPT;
    txs.push({
      date, valueDate: null, concept, detail: '', amount, balance: null,
      category: null, subcategory: null, isFixed: null,
      isInternal: false, isPaired: false, isCardCharge: false,
      isReturn: amount > 0 && !isReceipt,
      categoria_banco: catBanco || null,
    });
  }
  if (!txs.length) throw new Error('No se encontro ningun movimiento bajo la cabecera de la tarjeta.');
  sortTxs(txs);
  return {
    txs, warnings,
    meta: {
      banco: 'BBVA Tarjeta', filasLeidas: txs.length,
      rango: [txs[0].date, txs[txs.length - 1].date],
    },
  };
}

/**
 * Parejas pago de tarjeta <-> cargo en la cuenta BBVA: el abono
 * 'RECIBO MES ANTERIOR' de la tarjeta contra el cargo 'Recibo tarjeta
 * credito' de BBVA personal, con importe opuesto exacto y hasta 7 dias de
 * diferencia (a veces cruza fin de ano). Devuelve [[cargo, abono]].
 */
export function matchCardReceipts(allTxs) {
  const charges = allTxs.filter((t) => !t.isPaired && t.amount < 0 &&
    normalizeText(t.concept).startsWith(CARD_CHARGE_CONCEPT));
  const receipts = allTxs.filter((t) => !t.isPaired && t.amount > 0 &&
    normalizeText(t.concept).includes(CARD_RECEIPT_CONCEPT));
  const pairs = [];
  for (const receipt of receipts) {
    let best = null, bestDays = 8;
    for (const charge of charges) {
      if (Math.abs(Math.abs(charge.amount) - receipt.amount) > AMOUNT_TOLERANCE) continue;
      const days = Math.abs(daysBetween(charge.date, receipt.date));
      if (days <= 7 && days < bestDays) { best = charge; bestDays = days; }
    }
    if (best) pairs.push([best, receipt]);
  }
  return pairs;
}

/**
 * Validacion sin saldo para la tarjeta: pagos 'RECIBO MES ANTERIOR' sin
 * recibo pareja en BBVA y recibos de BBVA sin pareja en la tarjeta (esto
 * ultimo puede ser normal si el extracto no esta al dia). Llamar tras
 * aplicar las parejas en memoria.
 */
export function cardReceiptPairingWarnings(allTxs) {
  const msgs = [];
  for (const t of allTxs) {
    if (t.isPaired || t.isInternal) continue;
    if (t.amount > 0 && normalizeText(t.concept).includes(CARD_RECEIPT_CONCEPT)) {
      msgs.push(`Pago de tarjeta del ${fmtDateEs(t.date)} (${fmtEur(t.amount)}): ` +
        'no hay recibo pareja en BBVA; se cuenta como traspaso interno de momento.');
    }
  }
  for (const t of allTxs) {
    if (t.isPaired) continue;
    if (t.amount < 0 && normalizeText(t.concept).startsWith(CARD_CHARGE_CONCEPT)) {
      msgs.push(`'Recibo tarjeta credito' del ${fmtDateEs(t.date)} (${fmtEur(t.amount)}): ` +
        'sin pareja en el extracto de la tarjeta (normal si el extracto de la tarjeta no esta al dia).');
    }
  }
  return msgs;
}

// ---------------------------------------------------------------------------
// Importador CaixaBank (CSV ';' UTF-8)
// ---------------------------------------------------------------------------

const HEADER_LINE = ['CONCEPTO', 'FECHA', 'IMPORTE', 'SALDO'];
const IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,23}\b/;
const OPERATION_TYPES = [
  'TRASPASO PROPIO', 'TRASPASOS PROPIOS', 'TRANSF. A SU FAVOR', 'TRANSFERENCIAS RECIBIDAS',
  'PAGO TRANSFERENCIAS', 'PAGO CON TARJETA', 'BIZUM ENVIADO', 'BIZUM RECIBIDO',
  'REINT.CAJERO', 'DEVOLUCION COMPRA', 'PAGO NOMINA', 'PAG NOMINAS',
  'RECIBO DOMICILIADO', 'COMISIONES', 'EXTRACTO',
];

/** Lector CSV simple con separador ';' (sin comillas multinivel; los
 * extractos de CaixaBank no usan comillas). */
export function splitCsvLine(line, sep = ';') {
  return line.split(sep).map((c) => c.trim());
}

export function cleanConcept(concept) {
  const raw = String(concept || '').trim();
  const normalized = normalizeText(raw);
  let opType = null;
  for (const op of OPERATION_TYPES) {
    if (normalized.includes(normalizeText(op))) { opType = op; break; }
  }
  let cleaned = raw.replace(/\s+\d{3,}(?=\s|$)/g, '').replace(/\s+\d{4,}$/g, '');
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  let label = null;
  if (opType) {
    const remainder = normalized.replace(normalizeText(opType), ' ', 1).replace(/^[ .\-]+|[ .\-]+$/g, '').trim();
    if (remainder) {
      label = remainder.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());
    }
  }
  return { concept: opType || cleaned, label };
}

export function parseCaixaBank(text) {
  const lines = text.split(/\r?\n/);
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const parts = splitCsvLine(lines[i]);
    if (parts.slice(0, 4).map((p) => p.toUpperCase()).join(';') === HEADER_LINE.join(';')) {
      headerIndex = i; break;
    }
  }
  if (headerIndex < 0) {
    const primera = (lines.find((l) => l.trim()) || '').slice(0, 80);
    throw new Error("No se encontro la cabecera de datos 'Concepto;Fecha;Importe;Saldo'. " +
      `Comprueba que el fichero es un extracto CSV de CaixaBank. Primera linea del fichero: "${primera}"`);
  }

  // Metadatos: titulares (el segundo ocupa su propia linea sin ';'), IBAN,
  // periodo y saldo disponible.
  const meta = { titulares: [], iban: null, periodo: null, saldoDisponible: null };
  let holderPending = false;
  for (const line of lines.slice(0, headerIndex)) {
    if (!line.trim()) { holderPending = false; continue; }
    if (holderPending && !line.includes(';')) {
      meta.titulares.push(line.trim());
      holderPending = false;
      continue;
    }
    holderPending = false;
    const parts = splitCsvLine(line);
    const label = (parts[0] || '').toLowerCase();
    const value = parts.length > 1 ? parts[1] : '';
    if (label.startsWith('titular')) {
      if (value) meta.titulares.push(value);
      holderPending = true;
      continue;
    }
    const ibanMatch = line.toUpperCase().replace(/\s+/g, '').match(IBAN_RE);
    if (ibanMatch && !meta.iban) meta.iban = ibanMatch[0];
    if (label.startsWith('periodo') && value) meta.periodo = value;
    if (label.includes('saldo') && value) {
      try { meta.saldoDisponible = parseBalanceWithSuffix(value); } catch { /* ignora */ }
    }
  }

  const txs = [];
  const warnings = [];
  for (let pos = headerIndex + 1; pos < lines.length; pos++) {
    const parts = splitCsvLine(lines[pos]);
    if (!parts.some((p) => p !== '')) continue; // descarta ';;;' finales
    if (parts.length < 4) {
      warnings.push(`Linea ${pos + 1}: incompleta, se ha ignorado.`);
      continue;
    }
    const [conceptRaw, fechaRaw, importeRaw, saldoRaw] = parts;
    const date = parseDateEs(fechaRaw);
    if (!date) {
      if (importeRaw) warnings.push(`Linea ${pos + 1}: importe con fecha ilegible, se ha ignorado.`);
      continue;
    }
    let amount;
    try { amount = parseAmountEs(importeRaw); }
    catch { warnings.push(`Linea ${pos + 1}: importe ilegible, se ha ignorado.`); continue; }
    let balance = null;
    try { balance = parseBalanceWithSuffix(saldoRaw); }
    catch { warnings.push(`Linea ${pos + 1}: saldo ilegible ('${saldoRaw}').`); }
    const { concept, label } = cleanConcept(conceptRaw);
    txs.push({
      date, valueDate: null, concept, detail: label || '', amount, balance,
      category: null, subcategory: null, isFixed: null,
      isInternal: false, isPaired: false, isCardCharge: false,
    });
  }
  if (!txs.length) throw new Error('No se encontro ningun movimiento bajo la cabecera.');
  sortTxs(txs);
  return {
    txs, warnings,
    meta: {
      banco: 'CaixaBank', filasLeidas: txs.length, rango: [txs[0].date, txs[txs.length - 1].date],
      iban: meta.iban, titulares: meta.titulares, saldoDisponible: meta.saldoDisponible,
    },
  };
}

// ---------------------------------------------------------------------------
// Categorias y reglas (semilla)
// ---------------------------------------------------------------------------

/**
 * Categorias con el modelo del JSON de configuracion: id (jsonId), nombre,
 * grupo y tipo (ingreso / fijo / variable / ahorro / neutra).
 * - 'ahorro' (Ahorro e inversion) no cuenta como gasto.
 * - 'neutra' (Traspasos internos) solo se confirma con pareja entre cuentas
 *   propias; sin pareja el movimiento pasa a Por clasificar.
 */
export const DEFAULT_CATEGORY_DEFS = [
  { jsonId: 'nomina', name: 'Nómina', group: 'Ingresos', kind: 'ingreso' },
  { jsonId: 'otros_trabajo', name: 'Otros pagos del trabajo', group: 'Ingresos', kind: 'ingreso' },
  { jsonId: 'ingresos_terceros', name: 'Transferencias y Bizum recibidos', group: 'Ingresos', kind: 'ingreso' },
  { jsonId: 'vivienda', name: 'Vivienda y hogar', group: 'Necesidades', kind: 'variable' },
  { jsonId: 'suministros', name: 'Suministros y comunicaciones', group: 'Necesidades', kind: 'fijo' },
  { jsonId: 'alimentacion', name: 'Alimentación', group: 'Necesidades', kind: 'variable' },
  { jsonId: 'transporte', name: 'Transporte y vehículo', group: 'Necesidades', kind: 'variable' },
  { jsonId: 'salud', name: 'Salud y cuidado personal', group: 'Necesidades', kind: 'variable' },
  { jsonId: 'educacion', name: 'Educación y familia', group: 'Necesidades', kind: 'variable' },
  { jsonId: 'seguros', name: 'Seguros', group: 'Necesidades', kind: 'fijo' },
  { jsonId: 'impuestos', name: 'Impuestos y tasas', group: 'Necesidades', kind: 'fijo' },
  { jsonId: 'prestamos', name: 'Préstamos y deudas', group: 'Necesidades', kind: 'fijo' },
  { jsonId: 'personal_domestico', name: 'Personal doméstico', group: 'Necesidades', kind: 'fijo' },
  { jsonId: 'comisiones', name: 'Comisiones bancarias', group: 'Necesidades', kind: 'fijo' },
  { jsonId: 'trabajo_profesional', name: 'Trabajo y cuotas profesionales', group: 'Necesidades', kind: 'variable' },
  { jsonId: 'restauracion', name: 'Restauración y cafés', group: 'Estilo de vida', kind: 'variable' },
  { jsonId: 'ocio', name: 'Ocio, deporte y hobbies', group: 'Estilo de vida', kind: 'variable' },
  { jsonId: 'compras', name: 'Compras (ropa, online, otros)', group: 'Estilo de vida', kind: 'variable' },
  { jsonId: 'suscripciones', name: 'Suscripciones y servicios digitales', group: 'Estilo de vida', kind: 'fijo' },
  { jsonId: 'viajes', name: 'Viajes y vacaciones', group: 'Estilo de vida', kind: 'variable' },
  { jsonId: 'mascotas', name: 'Mascotas', group: 'Estilo de vida', kind: 'variable' },
  { jsonId: 'regalos', name: 'Regalos y donaciones', group: 'Estilo de vida', kind: 'variable' },
  { jsonId: 'efectivo', name: 'Efectivo (retiradas sin detalle)', group: 'Estilo de vida', kind: 'variable' },
  { jsonId: 'transferencias_personas', name: 'Transferencias a personas (revisar)', group: 'Por revisar', kind: 'variable' },
  { jsonId: 'inversion', name: 'Ahorro e inversión', group: 'Ahorro', kind: 'ahorro' },
  { jsonId: 'traspasos', name: 'Traspasos internos', group: 'Neutras', kind: 'neutra' },
  { jsonId: 'por_clasificar', name: 'Por clasificar', group: 'Por revisar', kind: 'variable' },
  { name: 'Tarjeta (sin detalle)', group: 'Por revisar', kind: 'variable' },
];

// Reglas genericas del JSON de ejemplo (docs/config-categorias.json), ya
// ficticias: sin etiquetas de traspaso personales ni nombres propios (esos se
// importan desde Ajustes y viven solo en IndexedDB). Prioridad 70: debajo de
// las reglas manuales (50) y de las aprendidas de la tarjeta (60).
const JSON_RULES = [
  ['traspasos', ['TRASPASO*', 'TRANSF A SU FAVOR', 'RECIBO MES ANTERIOR', 'RECIBO TARJETA CREDITO']],
  ['nomina', ['ABONO DE NOMINA']],
  ['restauracion', ['VENDING', 'EASY VENDING']],
  ['impuestos', ['IMPUESTO*', 'AYTO', 'AGENCIA TRIBUTARIA', 'AGENCIA ESTATAL*', 'DGT', 'NRC',
    'RECAUDACION', 'TRIBUT*', 'MULTA*']],
  ['prestamos', ['AMORTIZACION', 'PRESTAMO*', 'HIPOTECA*']],
  ['personal_domestico', ['PAG NOMINAS', 'TGSS', 'SEGURIDAD SOCIAL']],
  ['seguros', ['SEGURO*', 'SEG TRIMESTRAL', 'ESTARSEGURO', 'MAPFRE', 'AXA', 'ALLIANZ', 'MUTUA*']],
  ['comisiones', ['COMISION*']],
  ['efectivo', ['REINT*', 'REINTEGRO*', 'CAJERO*', 'RET EFECTIVO*', 'PRECIO REINT*']],
  ['inversion', ['KRAKEN EXCHANGE', 'VANGUARD', 'BROKER*', 'DEGIRO', 'MYINVESTOR', 'INDEXA',
    'FONDO*', 'KRAKEN*']],
  ['suministros', ['IBERDROLA', 'CURENERG*', 'CANAL DE ISABEL', 'NATURGY', 'ENDESA', 'REPSOL LUZ',
    'O MOVIL', 'O FIBRA', 'MOVISTAR', 'VODAFONE', 'ORANGE', 'DIGI', 'YOIGO', 'MASMOVIL', 'LOWI',
    'AGUA*', 'GAS NATURAL']],
  ['suscripciones', ['SPOTIFY*', 'NETFLIX', 'HBO', 'DISNEY*', 'DAZN', 'GOOGLE*', 'APPLE*', 'ICLOUD',
    'YOUTUBE', 'AMAZON PRIME', 'AMAZON MUSIC', 'PRIME VIDEO', 'TWITCH', 'PATREON', 'GRUPOS MEDIA']],
  ['viajes', ['AIRBNB', 'BOOKING', 'HOTEL*', 'PENTAHOTEL*', 'HOLIDAY INN', 'RYANAIR', 'VUELING',
    'IBERIA', 'EASYJET', 'AEROPUERTO*', 'AIRPORT*', 'BARAJAS', 'AVOLTA', 'TRENES COM',
    'NATIONAL EXPRESS', 'CASA RURAL', 'INTERMODAL', 'RENTACAR', 'BONIFICACION PACK VIAJES',
    'WH SMITH', 'HOSTAL*', 'CAMPING*', 'VIAJE*']],
  ['mascotas', ['VETERINARI*', 'TIENDANIMAL', 'PERRITOS', 'MASKOKOTA', 'PIENSO*']],
  ['salud', ['FARMACIA*', 'CLINICA*', 'HOSPITAL*', 'DENTAL*', 'DENTIST*', 'FISIOTERAPIA', 'OPTICA*',
    'PSICOTECNICO', 'GAFAS', 'PELUQUERIA*', 'ESTETICA', 'MEDIC*', 'OSTEO*', 'PODOLOG*', 'FISIO*']],
  ['educacion', ['COLEG*', 'COLE', 'CURSO*', 'ACADEMIA*', 'GUARDERIA*', 'EXCURSION*',
    'GRANJA ESCUELA', 'ESCUELA*', 'EXTRAESCOLAR*', 'AMPA', 'UNIVERSIDAD*', 'MATRICULA*']],
  ['trabajo_profesional', ['COLEGIADO', 'COLEGIO OFICIAL', 'CUOTA COLEGIAL']],
  ['transporte', ['REPSOL', 'WAYLET', 'SHELL', 'CEPSA', 'GALP', 'BP', 'GASOLINER*', 'GASOIL',
    'GASOLEO', 'UBER', 'CABIFY', 'TAXI*', 'FREE NOW', 'CRTM', 'APP CRTM', 'RENFE*', 'TREN',
    'TRENES', 'METRO', 'AUTOBUS*', 'PARKING*', 'APARCAMIENTO*', 'PEAJE*', 'TALLER*', 'MOTOR',
    'ITV', 'NEUMATIC*', 'ALSA', 'AUTOPISTA*', 'LAVADERO*']],
  ['vivienda', ['COM PROP*', 'COMUNIDAD*', 'SECURITAS*', 'CALDERA*', 'LEROY*', 'BRICO*', 'BAUHAUS',
    'IKEA', 'FERRETER*', 'BIMAGO', 'OBM', 'VENALTA*', 'CERRAJER*', 'FONTANER*', 'ELECTRICISTA*',
    'MUEBLES*', 'JARDIN*', 'VIVEROS*', 'ALQUILER*']],
  ['alimentacion', ['DIA', 'BM*', 'ALCAMPO', 'MI ALCAMPO*', 'LIDL', 'MERCADONA', 'CARREFOUR*',
    'ALDI', 'EROSKI', 'CONSUM', 'SUPERCOR*', 'HIPERCOR*', 'SUPER', 'SUPERMERCAD*', 'CARNICERIA*',
    'PESCADERIA*', 'FRUTERIA*', 'PANADERIA*', 'PANADEROS*', 'ALIMENTACION*', 'COMESTIBLES*',
    'ULTRAMARINOS*', 'CHARCUTERIA*', 'QUESOS*', 'MARKET*', 'PRODUCTOS*', 'NATULIM', 'SP NATULIM']],
  ['restauracion', ['BAR', 'BAR*', 'REST*', 'RESTAURANTE*', 'CAFE*', 'CAFETERIA*', 'PIZZ*', 'SUSHI*',
    'TRATTORIA*', 'TABERNA*', 'ASADOR*', 'HOSTELEROS*', 'SERV HOSTELEROS*', 'TOPPING*', 'HELADO*',
    'DO EAT*', 'VIPS', 'PRET A MANGER', 'STARBUCKS', 'CHURROS*', 'PASTELERIA*', 'LA PARRILLA*',
    'BODEGA*', 'CERVEZA*', 'PHO', 'MCDONALD*', 'BURGER*', 'KFC', 'TELEPIZZA', 'DOMINO*', 'GLOVO',
    'JUST EAT', 'UBER EATS', 'COMIDA*', 'PIZZERIA*']],
  ['ocio', ['PARQUE*', 'CINE*', 'TEATRO*', 'DECATHLON*', 'SPRINTER*', 'HOBBIES*', 'THOMANN*',
    'GIMNASIO*', 'GYM*', 'SPORT*', 'ENTRADAS*', 'EVENTBRITE', 'TICKETMASTER', 'LIBRERIA*',
    'JUGUETES*', 'ESCAPE*', 'BOWLING*', 'KARTING*', 'PADEL*', 'TENIS*', 'PISCINA*',
    'CASA DEL LIBRO']],
  ['regalos', ['REGALO*', 'LOTERIA*', 'DONACION*', 'ONG', 'ASOCIACION*', 'CRUZ ROJA', 'UNICEF']],
  ['compras', ['AMAZON*', 'TEMU*', 'ALIEXPRESS*', 'EBAY*', 'COMPRA PEDIDO', 'ZARA',
    'NEXT ONLINE', 'NEXT', 'LA REDOUTE', 'MARKS*', 'SHOPPING*', 'TIENDA*', 'PAYPAL', 'SHEIN',
    'PRIMARK', 'H M', 'MANGO', 'DECORACION*', 'WWW AMAZON*']],
  ['transferencias_personas', ['BIZUM ENVIADO', 'TRANSFERENCIA REALIZADA', 'PAGO TRANSFERENCIAS',
    'TRANSFER INMEDIATA', 'GASTOS', 'ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO',
    'AGO', 'AGOSTO', 'SEPT', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE']],
  ['ingresos_terceros', ['BIZUM RECIBIDO', 'TRANSFERENCIA RECIBIDA', 'TRANSFERENCIAS RECIBIDAS',
    'TRANSFERENCIA INMEDIATA RECIBIDA', 'DEVOLUCION*', 'ABONO DEVOLUCION*']],
];

function buildDefaultRules() {
  const byId = new Map(
    DEFAULT_CATEGORY_DEFS.filter((c) => c.jsonId).map((c) => [c.jsonId, c]));
  const out = [];
  for (const [catId, patterns] of JSON_RULES) {
    const cat = byId.get(catId);
    if (!cat) continue;
    for (const pattern of patterns) {
      out.push({
        keyword: pattern, field: 'all', category: cat.name, kind: cat.kind,
        isFixed: cat.kind === 'fijo' ? 1 : 0,
        priority: 70, origin: 'json', pattern: true,
      });
    }
  }
  return out;
}

export const DEFAULT_RULES = buildDefaultRules();

// Las etiquetas de traspaso (incluidas las personales) NO van en el codigo:
// se configuran en la app (Ajustes) y se guardan en IndexedDB.

// ---------------------------------------------------------------------------
// Categorizacion por reglas
// ---------------------------------------------------------------------------

/** Comercio normalizado: mayusculas, sin numeros ni signos, espacios unicos. */
export function normalizeMerchant(name) {
  return normalizeText(String(name || '').replace(/[0-9.,;:\-_/()*]+/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

/** Longitud del prefijo comun de dos textos. */
export function commonPrefixLen(a, b) {
  let i = 0;
  const n = Math.min(a.length, b.length);
  while (i < n && a[i] === b[i]) i++;
  return i;
}

/** Comprueba un patron normalizado contra un texto normalizado. Sin '*' final
 * la palabra o frase debe coincidir completa (limites de palabra); con '*'
 * final, la ultima palabra puede continuar ('AGENCIA ESTATAL*' encaja con
 * 'AGENCIA ESTATAL DE TRIBUTACION'). Las reglas aprendidas de la tarjeta
 * (origin 'tarjeta') ademas encajan por PREFIJO comun de al menos 10
 * caracteres, porque CaixaBank trunca los nombres de comercio. */
function matchRuleText(text, keyword, rule) {
  if (!text) return false;
  if (text === keyword) return true;
  if (rule.origin === 'tarjeta' && commonPrefixLen(text, keyword) >= 10) return true;
  const star = keyword.endsWith('*');
  const body = (star ? keyword.slice(0, -1) : keyword).trim();
  if (!body) return false;
  const esc = body.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?:^| )' + esc + (star ? '[^ ]*' : '') + '(?: |$)');
  return re.test(text);
}

/**
 * Motor de reglas: normaliza patron y texto (mayusculas, sin acentos, sin
 * digitos ni signos, caracteres rotos reparados) y busca el primero que
 * coincide por orden de prioridad (a igual prioridad, orden de insercion).
 * Busca en Concepto+Movimiento (mode 'all', BBVA cuenta) o solo en Concepto
 * (mode 'concepto', CaixaBank y tarjeta).
 */
export function applyRules(concept, detail, rules, mode = 'all') {
  const conceptN = normalizeRuleText(concept);
  const detailN = mode === 'concepto' ? '' : normalizeRuleText(detail);
  const sorted = [...rules].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  for (const rule of sorted) {
    const keyword = normalizeRuleText(rule.keyword);
    if (!keyword) continue;
    const field = (rule.field || 'all').toLowerCase();
    const targets = [];
    if (field === 'all' || field === 'concepto') targets.push(conceptN);
    if ((field === 'all' || field === 'detalle') && detailN) targets.push(detailN);
    if (targets.some((text) => matchRuleText(text, keyword, rule))) return rule;
  }
  return null;
}

/** Asigna categoria a los movimientos pendientes segun las reglas (in situ).
 * mode: 'all' (BBVA cuenta, busca en Concepto+Movimiento) o 'concepto'
 * (CaixaBank y tarjeta, solo Concepto). */
export function categorizePending(txs, rules, mode = 'all') {
  for (const tx of txs) {
    const match = applyRules(tx.concept, tx.detail, rules, mode);
    if (match) {
      tx.category = match.category;
      tx.subcategory = match.subcategory || null;
      tx.isFixed = match.isFixed ?? null;
    }
  }
  return txs;
}

/** Devoluciones ('DEVOLUCION COMPRA'): heredan la categoria del cargo original
 * (mismo importe absoluto y signo opuesto en <= 30 dias), aunque una regla la
 * haya clasificado antes; el abono resta del gasto de esa categoria. */
export function postprocessCaixaReturns(txs) {
  for (const tx of txs) {
    if (tx.amount <= 0) continue;
    if (!normalizeText(tx.concept).includes('DEVOLUCION')) continue;
    let best = null, bestDays = 31;
    for (const other of txs) {
      if (other === tx) continue;
      if (Math.sign(other.amount) === Math.sign(tx.amount)) continue;
      if (Math.abs(Math.abs(other.amount) - Math.abs(tx.amount)) > BALANCE_TOLERANCE) continue;
      const days = Math.abs(daysBetween(other.date, tx.date));
      if (days <= 30 && days < bestDays) { best = other; bestDays = days; }
    }
    tx.isReturn = true; // abono: resta del gasto de su categoria
    if (best && best.category != null) {
      tx.category = best.category;
      tx.subcategory = best.subcategory || null;
      tx.isFixed = best.isFixed ?? null;
    }
  }
  return txs;
}

export function daysBetween(isoA, isoB) {
  return Math.round((Date.parse(isoB) - Date.parse(isoA)) / 86400000);
}

// ---------------------------------------------------------------------------
// Traspasos internos
// ---------------------------------------------------------------------------

const AMOUNT_TOLERANCE = 0.02;
export const PAIR_DAYS_WINDOW = 3;

export function labelMatches(concept, detail, label, field) {
  const conceptN = normalizeText(concept), detailN = normalizeText(detail);
  const labelN = normalizeText(label);
  if (!labelN) return false;
  if ((field === 'all' || field === 'concepto') && conceptN.includes(labelN)) return true;
  if ((field === 'all' || field === 'movimiento' || field === 'detalle') && detailN.includes(labelN)) return true;
  return false;
}

/** Marca isInternal segun las etiquetas con tratamiento 'interno'. Devuelve ids cambiados. */
export function detectLabelBased(txs, labels) {
  const internal = labels.filter((l) => (l.treatment || 'interno') === 'interno');
  const changed = [];
  for (const tx of txs) {
    if (tx.isPaired) continue;
    const isInternal = internal.some((l) =>
      labelMatches(tx.concept, tx.detail, l.label, l.field || 'all'));
    if (isInternal !== !!tx.isInternal) {
      tx.isInternal = isInternal;
      changed.push(tx);
    }
  }
  return changed;
}

/**
 * Comercios de la tarjeta agrupados para sugerir reglas: nombre normalizado,
 * n. de compras, importe total (negativo) y categoria BBVA mas frecuente.
 * Solo comercios con nombre de al menos 10 caracteres (los mas cortos no dan
 * reglas fiables por prefijo). Ordenados por importe, del mayor al menor.
 */
export function cardMerchantSuggestions(cardTxs) {
  const map = new Map();
  for (const t of cardTxs) {
    if (t.amount >= 0) continue;
    if (normalizeText(t.concept) === CARD_RECEIPT_CONCEPT) continue;
    const name = normalizeMerchant(t.concept);
    if (name.length < 10) continue;
    const g = map.get(name) || { name, count: 0, total: 0, bankCats: new Map() };
    g.count++;
    g.total += t.amount;
    if (t.categoria_banco) g.bankCats.set(t.categoria_banco, (g.bankCats.get(t.categoria_banco) || 0) + 1);
    map.set(name, g);
  }
  return [...map.values()]
    .map((g) => ({
      name: g.name, count: g.count, total: g.total,
      categoriaBanco: [...g.bankCats.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null,
    }))
    .sort((a, b) => a.total - b.total);
}

function oppositeAmount(a, b) {
  return Math.abs(a + b) <= AMOUNT_TOLERANCE && Math.abs(a) > AMOUNT_TOLERANCE;
}

/**
 * Parejas salida/entrada entre cuentas propias: importe opuesto y <= 3 dias,
 * sin depender del texto del concepto. Incluye a los candidatos marcados por
 * etiquetas o categoria 'Traspasos internos': SOLO la pareja confirma el
 * traspaso. Respeta las decisiones recordadas.
 * Devuelve {clear: [[salida, entrada]], ambiguous: [[opciones...]]}.
 */
export function findPairCandidates(txs, decisions = []) {
  const decided = new Map(decisions.map((d) => [`${d.txOutId}|${d.txInId}`, d.decision]));
  const candidates = txs.filter((t) =>
    !t.isPaired && Math.abs(t.amount) > AMOUNT_TOLERANCE);
  const outs = candidates.filter((t) => t.amount < 0)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
  const ins = candidates.filter((t) => t.amount > 0);

  const usedOut = new Set(), usedIn = new Set();
  const clear = [], ambiguous = [];

  for (const out of outs) {
    if (usedOut.has(out.id)) continue;
    const matches = [];
    for (const inn of ins) {
      if (usedIn.has(inn.id) || inn.accountId === out.accountId) continue;
      if (!oppositeAmount(out.amount, inn.amount)) continue;
      const delta = Math.abs(daysBetween(out.date, inn.date));
      if (delta <= PAIR_DAYS_WINDOW) matches.push([out, inn, delta]);
    }
    if (!matches.length) continue;
    matches.sort((a, b) => a[2] - b[2] || a[1].id - b[1].id);
    const decidedPair = matches.find(([o, i]) => decided.get(`${o.id}|${i.id}`) === 'pair');
    const decidedNot = new Set(
      matches.filter(([o, i]) => decided.get(`${o.id}|${i.id}`) === 'not_pair').map(([o, i]) => `${o.id}|${i.id}`));
    const pending = matches.filter(([o, i]) => !decidedNot.has(`${o.id}|${i.id}`));
    if (decidedPair) {
      clear.push([decidedPair[0], decidedPair[1]]);
      usedOut.add(out.id); usedIn.add(decidedPair[1].id);
      continue;
    }
    if (pending.length === 1) {
      clear.push([pending[0][0], pending[0][1]]);
      usedOut.add(out.id); usedIn.add(pending[0][1].id);
      continue;
    }
    if (pending.length) ambiguous.push(pending.map(([o, i]) => [o, i]));
  }
  return { clear, ambiguous };
}

/** Total traspasado en el periodo: solo traspasos CONFIRMADOS con pareja
 * (isPaired), en positivos por su lado de salida. */
export function transfersMonthTotal(txs) {
  let total = 0;
  for (const tx of txs) {
    if (!tx.isPaired) continue;
    if (tx.amount < 0) total += Math.abs(tx.amount);
  }
  return total;
}

// ---------------------------------------------------------------------------
// Analitica
// ---------------------------------------------------------------------------

export function monthOf(iso) { return iso.slice(0, 7); }

/** Devolucion: abono que resta del gasto de su categoria en vez de contar
 * como ingreso. Cubre el flag isReturn y las DEVOLUCION COMPRA de CaixaBank
 * guardadas antes de que existiera el flag. */
export function isReturnTx(t) {
  return !!t.isReturn ||
    (t.amount > 0 && normalizeText(t.concept).includes('DEVOLUCION'));
}

/** Movimientos que cuentan para ingresos y gastos: sin traspasos CONFIRMADOS
 * (pareja) ni cargos de tarjeta cuando el extracto de la tarjeta tiene datos.
 * Los candidatos sin pareja (etiquetas, categoria 'Traspasos internos') NO se
 * excluyen aqui: pasan a Por clasificar y cuentan segun su importe. */
export function effectiveFlows(txs, accounts) {
  const cardIds = new Set(accounts.filter((a) => a.isCardAccount).map((a) => a.id));
  const cardHasData = cardIds.size > 0 &&
    txs.some((t) => cardIds.has(t.accountId));
  return txs.filter((t) =>
    !t.isPaired && !(cardHasData && t.isCardCharge));
}

/**
 * Mapa nombre de categoria -> tipo efectivo. 'Por clasificar' (jsonId o
 * nombre) se marca especial porque se comporta como categoria vacia.
 */
export function categoryKinds(categories) {
  const map = new Map();
  for (const c of categories || []) {
    const isPorClasificar = c.jsonId === 'por_clasificar' ||
      normalizeText(c.name) === 'POR CLASIFICAR';
    map.set(c.name, isPorClasificar ? 'por_clasificar' : (c.kind || 'variable'));
  }
  return map;
}

/**
 * Clasifica un movimiento ya filtrado (sin parejas) para ingresos y gastos:
 * - 'ingreso': suma a ingresos.
 * - 'gasto': suma a gastos (importes positivos RESTAN: abonos en categorias
 *   de gasto, devoluciones).
 * - 'ahorro': excluido (Ahorro e inversion no es gasto).
 * - 'traspaso': excluido (pagos de tarjeta sin pareja; las parejas ya se
 *   filtraron en effectiveFlows).
 */
export function classifyTx(tx, kinds) {
  const kind = tx.category == null ? null : (kinds.get(tx.category) ?? 'variable');
  if (tx.isPaired) return 'traspaso';
  if (tx.amount > 0 && normalizeText(tx.concept).includes(CARD_RECEIPT_CONCEPT)) {
    return 'traspaso'; // pago de tarjeta sin pareja: a la espera del recibo
  }
  if (isReturnTx(tx) && tx.amount > 0) return 'gasto';
  if (tx.amount < 0) return kind === 'ahorro' ? 'ahorro' : 'gasto';
  // Abonos (importe positivo):
  if (kind === 'ahorro') return 'ahorro';
  if (kind === 'ingreso' || kind == null || kind === 'por_clasificar' || kind === 'neutra') {
    return 'ingreso';
  }
  return 'gasto';
}

/** True si el movimiento debe salir en la cola de pendientes: sin categoria,
 * 'Por clasificar', o candidato a traspaso interno sin pareja confirmada. */
export function isPendingTx(tx, kinds) {
  if (tx.isPaired) return false;
  const kind = tx.category == null ? null : (kinds.get(tx.category) ?? 'variable');
  if (tx.category == null) return true;
  if (kind === 'neutra' || kind === 'por_clasificar') return true;
  if (tx.isInternal && (kind == null || kind === 'por_clasificar')) return true;
  return false;
}

export function cardChargeWarnings(txs, accounts) {
  const cardIds = new Set(accounts.filter((a) => a.isCardAccount).map((a) => a.id));
  if (!cardIds.size) return [];
  const cardHasData = txs.some((t) => cardIds.has(t.accountId));
  const hasCharges = txs.some((t) => t.isCardCharge);
  if (hasCharges && !cardHasData) {
    return ["Hay cargos de 'Recibo tarjeta credito' contados como gastos: el extracto " +
      'de la tarjeta no esta cargado (Tarjeta (sin detalle)).'];
  }
  if (hasCharges && cardHasData) {
    return ["Los 'Recibo tarjeta credito' se han excluido de los gastos porque el " +
      'extracto de la tarjeta esta cargado (evita contar doble).'];
  }
  return [];
}

/** Liquidez total a final de mes: ultimo saldo conocido de cada cuenta (del
 * extracto); si la cuenta aun no tiene movimientos con saldo, su saldo
 * inicial efectivo. */
export function liquidityAt(txs, accounts, endMonth) {
  const endIso = endMonth + '-31';
  let total = 0;
  for (const account of accounts) {
    const subset = txs.filter((t) => t.accountId === account.id && t.date <= endIso && t.balance != null);
    if (subset.length) {
      const latest = subset.reduce((a, b) => (a.date > b.date ? a : b));
      total += latest.balance;
    } else {
      total += accountEffectiveInitial(txs, account);
    }
  }
  return Math.round(total * 100) / 100;
}

/** Gasto mensual medio de los ultimos `months` meses (excluido el mes final).
 * Usa la clasificacion por tipo de categoria: los abonos restan y el ahorro
 * no cuenta como gasto. */
export function avgExpenseLastMonths(flows, endMonth, months = 6, kinds = new Map()) {
  const relevant = flows.filter((t) => classifyTx(t, kinds) === 'gasto');
  if (!relevant.length) return 0;
  const [y, m] = endMonth.split('-').map(Number);
  const monthly = new Map();
  for (const tx of relevant) {
    if (tx.month === undefined) continue;
    const [ty, tm] = tx.month.split('-').map(Number);
    const diff = (y - ty) * 12 + (m - tm);
    if (diff >= 1 && diff <= months) {
      monthly.set(tx.month, (monthly.get(tx.month) || 0) - tx.amount);
    }
  }
  if (!monthly.size) return 0;
  return [...monthly.values()].reduce((a, b) => a + b, 0) / monthly.size;
}

/** KPIs del mes (y del mes anterior para las variaciones), sin traspasos
 * confirmados. `categories` alimenta los tipos (fijo/variable/ahorro/neutra);
 * si no viene, se usan las categorias por defecto. */
export function monthKPIs(allTxs, accounts, month, categories = null, previousMonth = null) {
  const kinds = categories ? categoryKinds(categories)
    : categoryKinds(DEFAULT_CATEGORY_DEFS.map((c) => ({ name: c.name, kind: c.kind, jsonId: c.jsonId })));
  if (!previousMonth) {
    const [y, m] = month.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 2, 1));
    previousMonth = d.toISOString().slice(0, 7);
  }
  const withMonth = allTxs.map((t) => ({ ...t, month: monthOf(t.date) }));
  const flows = effectiveFlows(withMonth, accounts);

  const periodStats = (m) => {
    const sub = flows.filter((t) => t.month === m);
    let ingresos = 0, gastos = 0;
    for (const t of sub) {
      const bucket = classifyTx(t, kinds);
      if (bucket === 'ingreso') ingresos += t.amount;
      else if (bucket === 'gasto') gastos += -t.amount;
    }
    return { ingresos, gastos, ahorro: ingresos - gastos };
  };
  const cur = periodStats(month);
  const prev = periodStats(previousMonth);

  const liquidez = liquidityAt(withMonth, accounts, month);
  const gastoMedio = avgExpenseLastMonths(flows, month, 6, kinds);
  const prevGastoMedio = avgExpenseLastMonths(flows, previousMonth, 6, kinds);
  const colchon = gastoMedio > 0 ? liquidez / gastoMedio : 0;
  const prevLiquidez = liquidityAt(withMonth, accounts, previousMonth);
  const prevColchon = prevGastoMedio > 0 ? prevLiquidez / prevGastoMedio : 0;

  const subAll = withMonth.filter((t) => t.month === month);
  const traspasos = -subAll
    .filter((t) => t.amount < 0 && t.isPaired)
    .reduce((a, t) => a + t.amount, 0);

  return {
    month, ...cur,
    tasaAhorro: cur.ingresos > 0 ? cur.ahorro / cur.ingresos : 0,
    liquidez, mesesColchon: colchon, traspasosMes: traspasos,
    prevIngresos: prev.ingresos, prevGastos: prev.gastos, prevAhorro: prev.ahorro,
    prevTasaAhorro: prev.ingresos > 0 ? prev.ahorro / prev.ingresos : 0,
    prevLiquidez, prevMesesColchon: prevColchon,
    avisos: cardChargeWarnings(withMonth, accounts),
  };
}

/** Ingresos vs gastos vs ahorro por mes (ordenado), con tipos de categoria. */
export function monthlySeries(flows, kinds = new Map()) {
  const map = new Map();
  for (const tx of flows) {
    const m = monthOf(tx.date);
    const s = map.get(m) || { month: m, Ingresos: 0, Gastos: 0 };
    const bucket = classifyTx(tx, kinds);
    if (bucket === 'ingreso') s.Ingresos += tx.amount;
    else if (bucket === 'gasto') s.Gastos += -tx.amount;
    map.set(m, s);
  }
  return [...map.values()].sort((a, b) => (a.month < b.month ? -1 : 1))
    .map((s) => ({ ...s, Ahorro: s.Ingresos - s.Gastos }));
}

/** Donut del mes: [{category, subcategory, gasto}] ordenado descendente.
 * Solo movimientos que cuentan como gasto segun su tipo de categoria. */
export function expensesByCategoryDetail(flows, month, kinds = new Map()) {
  return expensesByCategoryRange(flows, [month], kinds);
}

/** Donut agregado sobre una LISTA de meses (rango): misma forma que el del
 * mes, sumando los gastos de cada categoria en todos los meses del rango. */
export function expensesByCategoryRange(flows, months, kinds = new Map()) {
  const set = new Set(months);
  const map = new Map();
  for (const tx of flows) {
    if (!set.has(monthOf(tx.date))) continue;
    if (classifyTx(tx, kinds) !== 'gasto') continue;
    // Un traspaso interno SIN pareja cuenta como gasto, pero se muestra bajo
    // 'Por clasificar' (la pareja es lo que confirma la exclusion).
    const kind = tx.category == null ? null : (kinds.get(tx.category) ?? 'variable');
    const category = !tx.category || kind === 'neutra' || kind === 'por_clasificar'
      ? 'Por clasificar'
      : tx.category;
    const subcategory = tx.subcategory || '';
    const key = category + '\u0000' + subcategory;
    map.set(key, (map.get(key) || 0) + -tx.amount);
  }
  return [...map.entries()]
    .map(([key, gasto]) => {
      const [category, subcategory] = key.split('\u0000');
      return { category, subcategory, gasto };
    })
    .filter((d) => d.gasto > 0)
    .sort((a, b) => b.gasto - a.gasto);
}

/**
 * Serie mensual de gasto para un subconjunto de movimientos (una categoria o
 * un comercio): [{month, gasto}] con un punto por cada mes de la lista, en el
 * mismo orden. Solo gastos segun su tipo de categoria.
 */
export function monthlyGastoSeries(flows, months, kinds = new Map(), filterTx = () => true) {
  const set = new Set(months);
  const totals = new Map();
  for (const tx of flows) {
    const m = monthOf(tx.date);
    if (!set.has(m)) continue;
    if (classifyTx(tx, kinds) !== 'gasto') continue;
    if (!filterTx(tx)) continue;
    totals.set(m, (totals.get(m) || 0) - tx.amount);
  }
  return months.map((m) => ({ month: m, gasto: Math.round((totals.get(m) || 0) * 100) / 100 }));
}

/** Texto de comercio de un movimiento: en BBVA cuenta el comercio esta en el
 * detalle (Movimiento/Observaciones), en CaixaBank y tarjeta en el Concepto. */
export function merchantLabel(tx) {
  const detailFirst = String(tx.detail || '').split('|')[0].trim();
  return normalizeMerchant(detailFirst || tx.concept || '');
}

/** Coincidencia de comercio por texto normalizado: el comercio empieza por la
 * consulta o la contiene como palabra entera (AMAZON encaja con AMAZON
 * MKTPLACE PMTS, no con CAMAZON). */
export function merchantLabelMatches(label, query) {
  const q = normalizeMerchant(query);
  if (!q || !label) return false;
  return label.startsWith(q) || label.includes(' ' + q);
}

/** Top comercios de un subconjunto de movimientos en un rango de meses:
 * [{name, count, total, categories}] ordenado por gasto. */
export function topMerchants(flows, months, kinds = new Map(), filterTx = () => true, limit = 10) {
  const set = new Set(months);
  const map = new Map();
  for (const tx of flows) {
    if (!set.has(monthOf(tx.date))) continue;
    if (classifyTx(tx, kinds) !== 'gasto') continue;
    if (!filterTx(tx)) continue;
    const name = merchantLabel(tx) || '(sin detalle)';
    const g = map.get(name) || { name, count: 0, total: 0, categories: new Set() };
    g.count++;
    g.total += -tx.amount;
    if (tx.category) g.categories.add(tx.category);
    map.set(name, g);
  }
  return [...map.values()]
    .map((g) => ({
      name: g.name, count: g.count, total: Math.round(g.total * 100) / 100,
      categories: [...g.categories],
    }))
    .filter((g) => g.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, limit);
}

/** Saldo inicial EFECTIVO de una cuenta: el saldo ANTES del primer movimiento
 * que trae saldo del extracto (es la referencia fiable); si el extracto no
 * trae saldos (tarjeta), el saldo inicial guardado. */
export function accountEffectiveInitial(txs, account) {
  const withBalance = txs
    .filter((t) => t.accountId === account.id && t.balance != null)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id || 0) - (b.id || 0)));
  if (!withBalance.length) return account.initialBalance || 0;
  const first = withBalance[0];
  return Math.round((first.balance - first.amount) * 100) / 100;
}

const r2 = (v) => Math.round(v * 100) / 100;

/** Evolucion del saldo: puntos [{date, cuenta, saldo}] por cuenta. El saldo
 * se ANCLA en los saldos reales del extracto (balance de cada movimiento)
 * cuando existen; entre ellos y despues del ultimo se interpola con los
 * importes. Asi la grafica cuadra siempre con el extracto, aunque el saldo
 * inicial guardado de la cuenta sea incorrecto. */
export function balanceEvolution(allTxs, accounts) {
  const points = [];
  for (const account of accounts) {
    const subset = allTxs
      .filter((t) => t.accountId === account.id)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id || 0) - (b.id || 0)));
    let running = accountEffectiveInitial(allTxs, account);
    for (const tx of subset) {
      running += tx.amount;
      if (tx.balance != null) running = tx.balance; // el extracto manda
      points.push({ date: tx.date, cuenta: account.name, saldo: r2(running) });
    }
  }
  return points;
}

/** Evolucion del saldo TOTAL: en cada fecha, la suma del ultimo saldo conocido
 * de cada cuenta (las que aun no se mueven contribuyen con su saldo inicial
 * efectivo). Los saldos del extracto anclan la serie de cada cuenta. */
export function balanceEvolutionTotal(allTxs, accounts) {
  const byAccount = accounts.map((account) => {
    const moves = allTxs
      .filter((t) => t.accountId === account.id)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.id || 0) - (b.id || 0)));
    return {
      id: account.id,
      initial: accountEffectiveInitial(allTxs, account),
      moves,
    };
  });
  const dates = [...new Set(allTxs.map((t) => t.date))].sort();
  const out = [];
  const current = new Map(byAccount.map(({ id, initial }) => [id, initial]));
  let prevTotal = null;
  for (const date of dates) {
    let changed = false;
    for (const { id, moves } of byAccount) {
      const todays = moves.filter((t) => t.date === date);
      if (!todays.length) continue;
      let acc = current.get(id);
      for (const tx of todays) {
        acc += tx.amount;
        if (tx.balance != null) acc = tx.balance; // el extracto manda
      }
      current.set(id, acc);
      changed = true;
    }
    const total = r2([...current.values()].reduce((s, v) => s + v, 0));
    if (changed || prevTotal === null || total !== prevTotal) {
      out.push({ date, saldo: total });
      prevTotal = total;
    }
  }
  return out;
}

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
 * Editable en Ajustes (se guarda en IndexedDB); las reglas tienen prioridad. */
export const CARD_CATEGORY_MAP_DEFAULTS = {
  'Ocio': 'Ocio',
  'Compras': 'Compras',
  'Transporte': 'Transporte',
  'Hogar': 'Hogar',
  'Viajes': 'Viajes',
  'Salud y belleza': 'Salud',
  'Efectivo y servicios bancarios': 'Comisiones',
  'Asociaciones y organizaciones': 'Otros gastos',
};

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
  const receipts = allTxs.filter((t) => !t.isPaired && !t.isInternal && t.amount > 0 &&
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

export const DEFAULT_CATEGORIES = [
  ['Vivienda', 'gasto', 1], ['Suministros', 'gasto', 1], ['Supermercado', 'gasto', 0],
  ['Transporte', 'gasto', 0], ['Salud', 'gasto', 0], ['Ocio', 'gasto', 0],
  ['Restauracion', 'gasto', 0], ['Suscripciones', 'gasto', 1], ['Seguros', 'gasto', 1],
  ['Impuestos', 'gasto', 1], ['Prestamos', 'gasto', 1], ['Comisiones', 'gasto', 1],
  ['Educacion', 'gasto', 0], ['Ropa', 'gasto', 0], ['Personal domestico', 'gasto', 1],
  ['Viajes', 'gasto', 0], ['Compras', 'gasto', 0], ['Hogar', 'gasto', 0],
  ['Otros gastos', 'gasto', 0], ['Tarjeta (sin detalle)', 'gasto', 0],
  ['Nomina', 'ingreso', 1], ['Otros ingresos', 'ingreso', 0],
];

export const DEFAULT_RULES = [
  ['ABONO DE NOMINA', 'concepto', 'Nomina', 'ingreso', 1],
  ['PAG NOMINAS', 'concepto', 'Personal domestico', 'gasto', 1],
  ['TGSS.COTIZACION', 'all', 'Personal domestico', 'gasto', 1],
  ['AMORTIZACION', 'all', 'Prestamos', 'gasto', 1],
  ['COMISION', 'concepto', 'Comisiones', 'gasto', 1],
  ['IMPUESTO', 'all', 'Impuestos', 'gasto', 1],
  ['HACIENDA', 'all', 'Impuestos', 'gasto', 1],
  ['SEGURO', 'all', 'Seguros', 'gasto', 1],
  ['ADEUDO DIRECTO SEPA', 'concepto', 'Otros gastos', 'gasto', 1],
  ['RECIBO SEPA', 'concepto', 'Otros gastos', 'gasto', 1],
  ['MERCADONA', 'all', 'Supermercado', 'gasto', 0],
  ['DIA', 'all', 'Supermercado', 'gasto', 0],
  ['CARREFOUR', 'all', 'Supermercado', 'gasto', 0],
  ['LIDL', 'all', 'Supermercado', 'gasto', 0],
  ['ALCAMPO', 'all', 'Supermercado', 'gasto', 0],
  ['CONSUM', 'all', 'Supermercado', 'gasto', 0],
  ['GASOLINERA', 'all', 'Transporte', 'gasto', 0],
  ['REPSOL', 'all', 'Transporte', 'gasto', 0],
  ['CERCANIAS', 'all', 'Transporte', 'gasto', 0],
  ['METRO', 'all', 'Transporte', 'gasto', 0],
  ['FARMACIA', 'all', 'Salud', 'gasto', 0],
  ['NETFLIX', 'all', 'Suscripciones', 'gasto', 1],
  ['SPOTIFY', 'all', 'Suscripciones', 'gasto', 1],
  ['MOVISTAR', 'all', 'Suministros', 'gasto', 1],
  ['VODAFONE', 'all', 'Suministros', 'gasto', 1],
  ['IBERDROLA', 'all', 'Suministros', 'gasto', 1],
  ['ENDESA', 'all', 'Suministros', 'gasto', 1],
  ['ALQUILER', 'all', 'Vivienda', 'gasto', 1],
  ['COMUNIDAD', 'all', 'Vivienda', 'gasto', 1],
  ['COLEGIO', 'all', 'Educacion', 'gasto', 0],
  ['GUARDERIA', 'all', 'Educacion', 'gasto', 0],
  ['ZARA', 'all', 'Ropa', 'gasto', 0],
  ['H&M', 'all', 'Ropa', 'gasto', 0],
  ['MCDONALD', 'all', 'Restauracion', 'gasto', 0],
  ['TELEPIZZA', 'all', 'Restauracion', 'gasto', 0],
  ['GLOVO', 'all', 'Restauracion', 'gasto', 0],
  ['CINE', 'all', 'Ocio', 'gasto', 0],
  ['TRAUMATOLOGO', 'all', 'Salud', 'gasto', 0],
].map(([keyword, field, category, kind, isFixed], i) => (
  { keyword, field, category, kind, isFixed, priority: 100 + i }));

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

/** Primera regla que encaja (por prioridad) sobre texto normalizado, o null.
 * Las reglas aprendidas de la tarjeta (origin 'tarjeta') tambien encajan por
 * PREFIJO de al menos 10 caracteres: CaixaBank trunca los nombres de comercio
 * ('HEREDEROS DE J CO' frente a 'HEREDEROS DE J COLMENA'). */
export function applyRules(concept, detail, rules) {
  const conceptN = normalizeText(concept);
  const detailN = normalizeText(detail);
  const sorted = [...rules].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  for (const rule of sorted) {
    const keyword = normalizeText(rule.keyword);
    if (!keyword) continue;
    const field = (rule.field || 'all').toLowerCase();
    const haystacks = [];
    if (field === 'all' || field === 'concepto') haystacks.push(conceptN);
    if (field === 'all' || field === 'detalle') haystacks.push(detailN);
    if (haystacks.some((h) => h && (h.includes(keyword) ||
        (rule.origin === 'tarjeta' && commonPrefixLen(h, keyword) >= 10)))) return rule;
  }
  return null;
}

/** Asigna categoria a los movimientos pendientes segun las reglas (in situ). */
export function categorizePending(txs, rules) {
  for (const tx of txs) {
    const match = applyRules(tx.concept, tx.detail, rules);
    if (match) {
      tx.category = match.category;
      tx.subcategory = match.subcategory || null;
      tx.isFixed = match.isFixed ?? null;
    }
  }
  return txs;
}

/** Devoluciones ('DEVOLUCION COMPRA'): heredan la categoria del cargo original
 * (mismo importe absoluto y signo opuesto en <= 30 dias). */
export function postprocessCaixaReturns(txs) {
  for (const tx of txs) {
    if (tx.category != null || tx.amount <= 0) continue;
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
 * sin depender del texto del concepto. Respeta las decisiones recordadas.
 * Devuelve {clear: [[salida, entrada]], ambiguous: [[opciones...]]}.
 */
export function findPairCandidates(txs, decisions = []) {
  const decided = new Map(decisions.map((d) => [`${d.txOutId}|${d.txInId}`, d.decision]));
  const candidates = txs.filter((t) =>
    !t.isInternal && !t.isPaired && Math.abs(t.amount) > AMOUNT_TOLERANCE);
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

/** Total traspasado en el periodo (suma de salidas internas, en positivo). */
export function transfersMonthTotal(txs) {
  let total = 0;
  for (const tx of txs) {
    if (!(tx.isInternal || tx.isPaired)) continue;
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

/** Movimientos que cuentan para ingresos y gastos: sin traspasos internos ni
 * emparejados; excluye cargos de tarjeta si el extracto de la tarjeta tiene datos. */
export function effectiveFlows(txs, accounts) {
  const cardIds = new Set(accounts.filter((a) => a.isCardAccount).map((a) => a.id));
  const cardHasData = cardIds.size > 0 &&
    txs.some((t) => cardIds.has(t.accountId));
  return txs.filter((t) =>
    !t.isInternal && !t.isPaired && !(cardHasData && t.isCardCharge));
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

/** Liquidez total a final de mes: ultimo saldo conocido de cada cuenta. */
export function liquidityAt(txs, accounts, endMonth) {
  const endIso = endMonth + '-31';
  let total = 0;
  for (const account of accounts) {
    const subset = txs.filter((t) => t.accountId === account.id && t.date <= endIso && t.balance != null);
    if (subset.length) {
      const latest = subset.reduce((a, b) => (a.date > b.date ? a : b));
      total += latest.balance;
    } else {
      total += account.initialBalance || 0;
    }
  }
  return total;
}

/** Gasto mensual medio de los ultimos `months` meses (excluido el mes final).
 * Las devoluciones (isReturn, abonos) restan del gasto de su mes. */
export function avgExpenseLastMonths(flows, endMonth, months = 6) {
  const relevant = flows.filter((t) => t.amount < 0 || isReturnTx(t));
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

/** KPIs del mes (y del mes anterior para las variaciones), sin traspasos internos. */
export function monthKPIs(allTxs, accounts, month, previousMonth = null) {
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
      if (t.amount < 0) gastos += -t.amount;
      else if (isReturnTx(t)) gastos -= t.amount; // devolucion: resta del gasto
      else ingresos += t.amount;
    }
    return { ingresos, gastos, ahorro: ingresos - gastos };
  };
  const cur = periodStats(month);
  const prev = periodStats(previousMonth);

  const liquidez = liquidityAt(withMonth, accounts, month);
  const gastoMedio = avgExpenseLastMonths(flows, month, 6);
  const prevGastoMedio = avgExpenseLastMonths(flows, previousMonth, 6);
  const colchon = gastoMedio > 0 ? liquidez / gastoMedio : 0;
  const prevLiquidez = liquidityAt(withMonth, accounts, previousMonth);
  const prevColchon = prevGastoMedio > 0 ? prevLiquidez / prevGastoMedio : 0;

  const subAll = withMonth.filter((t) => t.month === month);
  const traspasos = -subAll
    .filter((t) => t.amount < 0 && (t.isInternal || t.isPaired))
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

/** Ingresos vs gastos vs ahorro por mes (ordenado). */
export function monthlySeries(flows) {
  const map = new Map();
  for (const tx of flows) {
    const m = monthOf(tx.date);
    const s = map.get(m) || { month: m, Ingresos: 0, Gastos: 0 };
    if (tx.amount < 0) s.Gastos += -tx.amount;
    else if (isReturnTx(tx)) s.Gastos -= tx.amount;
    else s.Ingresos += tx.amount;
    map.set(m, s);
  }
  return [...map.values()].sort((a, b) => (a.month < b.month ? -1 : 1))
    .map((s) => ({ ...s, Ahorro: s.Ingresos - s.Gastos }));
}

/** Donut del mes: [{category, subcategory, gasto}] ordenado descendente. */
export function expensesByCategoryDetail(flows, month) {
  const map = new Map();
  for (const tx of flows) {
    if (monthOf(tx.date) !== month) continue;
    if (tx.amount >= 0 && !isReturnTx(tx)) continue;
    const category = tx.category || '(sin categoria)';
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

/** Evolucion del saldo: puntos [{date, cuenta, saldo}] por cuenta. */
export function balanceEvolution(allTxs, accounts) {
  const points = [];
  for (const account of accounts) {
    const subset = allTxs.filter((t) => t.accountId === account.id).sort((a, b) => (a.date < b.date ? -1 : 1));
    let running = account.initialBalance || 0;
    for (const tx of subset) {
      running += tx.amount;
      points.push({ date: tx.date, cuenta: account.name, saldo: running });
    }
  }
  return points;
}

/** Evolucion del saldo TOTAL: en cada fecha, la suma del ultimo saldo conocido
 * de cada cuenta (las que aun no se mueven contribuyen con su saldo inicial). */
export function balanceEvolutionTotal(allTxs, accounts) {
  const byAccount = new Map();
  for (const account of accounts) {
    const subset = allTxs.filter((t) => t.accountId === account.id).sort((a, b) => (a.date < b.date ? -1 : 1));
    byAccount.set(account.id, { initial: account.initialBalance || 0, moves: subset });
  }
  const dates = [...new Set(allTxs.map((t) => t.date))].sort();
  const out = [];
  let last = new Map([...byAccount.entries()].map(([id, a]) => [id, a.initial]));
  let prevTotal = null;
  for (const date of dates) {
    let changed = false;
    for (const [id, a] of byAccount) {
      const moves = a.moves.filter((t) => t.date === date);
      if (moves.length) {
        last.set(id, a.initial + moves.reduce((s, t) => s + t.amount, 0)
          // importa el orden intradia: recorre todas las anteriores tambien
          + a.moves.filter((t) => t.date < date).reduce((s, t) => s + t.amount, 0));
        changed = true;
      }
    }
    const total = [...last.values()].reduce((s, v) => s + v, 0);
    if (changed || prevTotal === null || total !== prevTotal) {
      out.push({ date, saldo: total });
      prevTotal = total;
    }
  }
  return out;
}

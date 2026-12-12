/**
 * Tests de la logica portada (docs/js/core.js + docs/js/xlsx.js) contra los
 * extractos de ejemplo generados por scripts/generar_datos_ejemplo.py.
 *
 * Ejecutar:  python scripts/generar_datos_ejemplo.py && node --test tests/
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  normalizeText, parseDateEs, parseAmountEs, parseBalanceWithSuffix,
  validateBalanceChain, assignFingerprints, parseBBVARows, parseCaixaBank,
  cleanConcept, applyRules, categorizePending, postprocessCaixaReturns,
  detectLabelBased, findPairCandidates, monthKPIs, monthlySeries,
  expensesByCategoryDetail, balanceEvolution, balanceEvolutionTotal,
  DEFAULT_RULES, parseBBVACard, isBBVACardRows, matchCardReceipts,
  cardReceiptPairingWarnings, CARD_RECEIPT_CONCEPT, CARD_CATEGORY_MAP_DEFAULTS,
  normalizeMerchant, cardMerchantSuggestions, commonPrefixLen, DEFAULT_CATEGORIES,
} from '../docs/js/core.js';
import { readSheetRows } from '../docs/js/xlsx.js';

// Etiquetas ficticias solo para tests (las reales se configuran en Ajustes).
const TEST_TRANSFER_LABELS = [
  ['GASTO SEMANA', 'interno'], ['MUEBLES DEL ESTE', 'interno'],
  ['TRASPASO PROPIO', 'interno'],
  ['TRASPASOS PROPIOS', 'interno'], ['TRANSF. A SU FAVOR', 'interno'],
];

// Carga SheetJS desde lib/ (incluido en el proyecto) para los tests en Node.
// Se evalua en un sandbox sin module/exports para que el UMD exponga XLSX
// global, igual que en el navegador.
import vm from 'node:vm';
const _xlsxCode = readFileSync(new URL('../docs/lib/xlsx.full.min.js', import.meta.url), 'utf-8');
const _sandbox = {};
vm.createContext(_sandbox);
vm.runInContext(_xlsxCode + '\n;globalThis.XLSX = typeof XLSX !== "undefined" ? XLSX : null;', _sandbox);
globalThis.XLSX = _sandbox.XLSX;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTRACTOS = path.join(ROOT, 'extractos');

const tx = (over = {}) => ({
  date: '2025-05-01', valueDate: null, concept: '', detail: '', amount: 0,
  balance: null, category: null, subcategory: null, isFixed: null,
  isInternal: false, isPaired: false, isCardCharge: false, ...over,
});

// --- Normalizacion y parseo ---------------------------------------------------

test('normalizeText: mayusculas, sin tildes y ? reparado', () => {
  assert.equal(normalizeText('Amortización'), 'AMORTIZACION');
  assert.equal(normalizeText('A?O 2025'), 'ANO 2025');
  assert.equal(normalizeText('Pe?A'), 'PENA');
  assert.equal(normalizeText('  Doble   espacio '), 'DOBLE ESPACIO');
});

test('parseDateEs y formatos espanoles', () => {
  assert.equal(parseDateEs('31/05/2025'), '2025-05-31');
  assert.equal(parseDateEs('2-3-25'), '2025-03-02');
  assert.equal(parseDateEs('2025-05-31'), '2025-05-31');
  assert.equal(parseDateEs('nada'), null);
  assert.equal(parseAmountEs('-79.53'), -79.53);
  assert.equal(parseAmountEs('1.234,56'), 1234.56);
  assert.equal(parseAmountEs('(42,10)'), -42.10);
  assert.equal(parseBalanceWithSuffix('14.998,15EUR'), 14998.15);
});

test('validateBalanceChain: cadena correcta sin avisos', () => {
  // Fichero del mas reciente al mas antiguo.
  const txs = [
    tx({ date: '2025-05-02', amount: -50, balance: 950 }),
    tx({ date: '2025-05-01', amount: -100, balance: 1000 }),
  ];
  assert.deepEqual(validateBalanceChain(txs, 950), []);
});

test('validateBalanceChain: detecta salto y saldo de cabecera', () => {
  // Cadena coherente: 01: -100 -> 900; 02: -50 -> 850; 03: +60 -> 910.
  const ok = [
    tx({ date: '2025-05-03', amount: 60, balance: 910 }),
    tx({ date: '2025-05-02', amount: -50, balance: 850 }),
    tx({ date: '2025-05-01', amount: -100, balance: 900 }),
  ];
  assert.deepEqual(validateBalanceChain(ok, 910), []);
  // Salto: el saldo del 01 no encaja con el del 02 (se esperaba 900).
  const conSalto = [ok[0], ok[1], tx({ date: '2025-05-01', amount: -100, balance: 950 })];
  const w = validateBalanceChain(conSalto, 910);
  assert.equal(w.length, 1);
  assert.match(w[0], /Salto de saldo el 02\/05\/2025/);
  // Cabecera discrepante.
  assert.equal(validateBalanceChain(ok, 999).length, 1);
  assert.match(validateBalanceChain(ok, 999)[0], /Saldo disponible/);
});

test('assignFingerprints: ocurrencias identicas del mismo dia se conservan', () => {
  const mk = () => tx({ date: '2025-05-01', concept: 'BIZUM', amount: -5, balance: 100 });
  const a = mk(), b = mk();
  assignFingerprints(1, [a, b]);
  assert.notEqual(a.fingerprint, b.fingerprint);
});

// --- Importadores -------------------------------------------------------------

async function loadSamples() {
  const bbvaBytes = readFileSync(path.join(EXTRACTOS, 'bbva_personal_ejemplo.xlsx'));
  const bbvaRows = await readSheetRows(bbvaBytes.buffer.slice(
    bbvaBytes.byteOffset, bbvaBytes.byteOffset + bbvaBytes.byteLength), 'Informe BBVA');
  const bbva = parseBBVARows(bbvaRows);
  const cardBytes = readFileSync(path.join(EXTRACTOS, 'bbva_tarjeta_ejemplo.xlsx'));
  const cardRows = await readSheetRows(cardBytes.buffer.slice(
    cardBytes.byteOffset, cardBytes.byteOffset + cardBytes.byteLength), 'Informe BBVA');
  const card = parseBBVACard(cardRows);
  const caixaP = parseCaixaBank(readFileSync(path.join(EXTRACTOS, 'caixabank_personal_ejemplo.csv'), 'utf-8'));
  const caixaC = parseCaixaBank(readFileSync(path.join(EXTRACTOS, 'caixabank_comun_ejemplo.csv'), 'utf-8'));
  return { bbva, card, caixaP, caixaC };
}

test('xlsx: lee la hoja Informe BBVA cruda (cabecera y Divisa duplicada)', async () => {
  const bytes = readFileSync(path.join(EXTRACTOS, 'bbva_personal_ejemplo.xlsx'));
  const rows = await readSheetRows(bytes.buffer.slice(
    bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 'Informe BBVA');
  const headerRows = rows.filter((r) => r.some((c) => c.v === 'Fecha valor'));
  assert.equal(headerRows.length, 1);
  const headerNorm = headerRows[0].map((c) => normalizeText(c.v));
  // El fichero trae dos columnas 'Divisa'; parseBBVARows renombra la segunda
  // a Divisa_saldo (se comprueba en el test del parser y del flujo completo).
  assert.equal(headerNorm.filter((h) => h === 'DIVISA').length, 2);
  assert.ok(headerNorm.includes('DISPONIBLE'));
  assert.ok(headerNorm.includes('MOVIMIENTO'));
});

test('parseBBVARows: 36 movimientos, tarjeta y saldo coherente', async () => {
  const { bbva } = await loadSamples();
  assert.equal(bbva.meta.filasLeidas, 36);
  assert.equal(bbva.warnings.length, 0);
  assert.equal(bbva.txs.filter((t) => t.isCardCharge).length, 3);
  assert.equal(bbva.txs[0].date, '2025-03-15'); // ordenado cronologico
  assert.equal(bbva.txs[bbva.txs.length - 1].date, '2025-05-31');
});

test('parseCaixaBank: IBAN, dos titulares y saldo de cabecera', async () => {
  const { caixaP, caixaC } = await loadSamples();
  assert.equal(caixaP.meta.iban, 'ES9121000418450200051332');
  assert.deepEqual(caixaP.meta.titulares, ['ANA TORRES LARA']);
  assert.equal(caixaP.meta.saldoDisponible, 14998.15);
  assert.equal(caixaP.warnings.length, 0);
  assert.deepEqual(caixaC.meta.titulares, ['ANA TORRES LARA', 'LUIS SERRA MONTES']);
  assert.equal(caixaC.txs[caixaC.txs.length - 1].balance, 8450.3);
  assert.equal(validateBalanceChain(caixaP.txs, caixaP.meta.saldoDisponible).length, 0);
  assert.equal(validateBalanceChain(caixaC.txs, caixaC.meta.saldoDisponible).length, 0);
});

test('cleanConcept: quita numeros de comercio y separa etiquetas', () => {
  assert.deepEqual(cleanConcept('DIA 16165'), { concept: 'DIA', label: null });
  const marzo = cleanConcept('TRASPASO PROPIO Marzo');
  assert.equal(marzo.concept, 'TRASPASO PROPIO');
  assert.equal(marzo.label, 'Marzo');
  assert.equal(cleanConcept('PAG NOMINAS MARIA').concept, 'PAG NOMINAS');
});

// --- Categorizacion ------------------------------------------------------------

test('reglas: nomina, PAG NOMINAS como salida y comisiones fijas', () => {
  const m = applyRules('Abono de nómina', 'EMPRESA SL', DEFAULT_RULES);
  assert.equal(m.category, 'Nomina');
  assert.equal(applyRules('PAG NOMINAS', 'MARIA', DEFAULT_RULES).category, 'Personal domestico');
  const com = applyRules('Comisión', 'MANTENIMIENTO', DEFAULT_RULES);
  assert.equal(com.category, 'Comisiones');
  assert.equal(com.isFixed, 1);
});

test('categorizePending + devoluciones heredan categoria', () => {
  const txs = [
    tx({ concept: 'PAGO CON TARJETA', detail: '', amount: -38.20, date: '2025-05-24' }),
    tx({ concept: 'DEVOLUCION COMPRA', detail: '', amount: 38.20, date: '2025-05-23' }),
    tx({ concept: 'MERCADONA MADRID', amount: -92.10 }),
  ];
  categorizePending(txs, DEFAULT_RULES);
  postprocessCaixaReturns(txs);
  assert.equal(txs[2].category, 'Supermercado');
  // La devolucion copia la categoria del cargo si este tiene categoria; aqui
  // el cargo no encaja en reglas, asi que queda sin categoria.
  assert.equal(txs[0].category, null);
  const conCategoria = [
    tx({ concept: 'MERCADONA', amount: -38.20, date: '2025-05-20', category: null }),
    tx({ concept: 'DEVOLUCION COMPRA', amount: 38.20, date: '2025-05-23', category: null }),
  ];
  categorizePending(conCategoria, DEFAULT_RULES);
  postprocessCaixaReturns(conCategoria);
  assert.equal(conCategoria[0].category, 'Supermercado');
  assert.equal(conCategoria[1].category, 'Supermercado');
});

// --- Traspasos -----------------------------------------------------------------

test('etiquetas marcan traspasos internos', () => {
  const labels = TEST_TRANSFER_LABELS.map(([label, treatment], i) => (
    { id: i + 1, label, treatment, field: 'all' }));
  const txs = [
    tx({ concept: 'Transferencia realizada', detail: 'GASTO SEMANA', amount: -450 }),
    tx({ concept: 'TRASPASO PROPIO', amount: -250 }),
    tx({ concept: 'Compra con tarjeta', detail: 'MERCADONA', amount: -90 }),
  ];
  const changed = detectLabelBased(txs, labels);
  assert.equal(txs[0].isInternal, true);
  assert.equal(txs[1].isInternal, true);
  assert.equal(txs[2].isInternal, false);
  assert.equal(changed.length, 2);
});

test('emparejamiento: salida y entrada opuestas en <= 3 dias, sin texto', () => {
  const txs = [
    tx({ id: 1, accountId: 1, date: '2025-05-05', amount: -400, concept: 'Transferencia realizada' }),
    tx({ id: 2, accountId: 3, date: '2025-05-06', amount: 400, concept: 'TRANSFERENCIAS RECIBIDAS' }),
    tx({ id: 3, accountId: 1, date: '2025-05-10', amount: -100, concept: 'X' }),
  ];
  const { clear, ambiguous } = findPairCandidates(txs, []);
  assert.equal(clear.length, 1);
  assert.deepEqual([clear[0][0].id, clear[0][1].id], [1, 2]);
  assert.equal(ambiguous.length, 0);
});

test('emparejamiento: decision not_pair descarta la pareja', () => {
  const txs = [
    tx({ id: 1, accountId: 1, date: '2025-05-05', amount: -400 }),
    tx({ id: 2, accountId: 2, date: '2025-05-06', amount: 400 }),
  ];
  const d1 = findPairCandidates(txs, [{ txOutId: 1, txInId: 2, decision: 'not_pair' }]);
  assert.equal(d1.clear.length, 0);
  const d2 = findPairCandidates(txs, [{ txOutId: 1, txInId: 2, decision: 'pair' }]);
  assert.equal(d2.clear.length, 1);
});

// --- Analitica con los tres extractos --------------------------------------------

test('flujo completo con los extractos de ejemplo', async () => {
  const { bbva, caixaP, caixaC } = await loadSamples();
  // El saldo inicial de cada cuenta es el ANTERIOR al primer movimiento
  // importado (ultimo saldo del extracto menos la suma de sus importes).
  const accounts = [
    { id: 1, name: 'BBVA', bank: 'BBVA', type: 'personal', initialBalance: 4128.75, isCardAccount: false },
    { id: 2, name: 'CaixaP', bank: 'CaixaBank', type: 'personal', initialBalance: 14588.94, isCardAccount: false },
    { id: 3, name: 'CaixaC', bank: 'CaixaBank', type: 'comun', initialBalance: 8359.55, isCardAccount: false },
  ];
  const sets = [bbva.txs, caixaP.txs, caixaC.txs];
  sets.forEach((s) => categorizePending(s, DEFAULT_RULES));
  postprocessCaixaReturns(caixaP.txs);
  const all = [
    ...sets[0].map((t, i) => ({ id: 100 + i, accountId: 1, ...t })),
    ...sets[1].map((t, i) => ({ id: 200 + i, accountId: 2, ...t })),
    ...sets[2].map((t, i) => ({ id: 300 + i, accountId: 3, ...t })),
  ];
  detectLabelBased(all, TEST_TRANSFER_LABELS.map(([label, treatment], i) => (
    { id: i + 1, label, treatment, field: 'all' })));
  const { clear } = findPairCandidates(all, []);
  assert.equal(clear.length, 1); // -400 BBVA 05/05 <-> +400 comun 06/05
  for (const [out, inn] of clear) {
    out.isPaired = true; inn.isPaired = true;
  }

  const kpis = monthKPIs(all, accounts, '2025-05');
  assert.equal(kpis.ingresos.toFixed(2), '5030.60');
  assert.equal(kpis.gastos.toFixed(2), '4249.60');
  assert.equal(kpis.ahorro.toFixed(2), '781.00');
  assert.equal(kpis.traspasosMes.toFixed(2), '1220.00');
  assert.ok(kpis.mesesColchon > 10);

  const series = monthlySeries(all.filter((t) => !t.isInternal && !t.isPaired));
  assert.equal(series.length, 3);
  const donut = expensesByCategoryDetail(
    all.filter((t) => !t.isInternal && !t.isPaired), '2025-05');
  assert.ok(donut.length >= 8);
  assert.equal(donut[0].category, 'Personal domestico'); // PAG NOMINAS 950 + TGSS

  const total = balanceEvolutionTotal(all, accounts);
  assert.ok(total.length > 10);
  // Suma de los ultimos saldos conocidos de las tres cuentas.
  assert.equal(total[total.length - 1].saldo.toFixed(2), '28884.56');
  assert.equal(total[0].saldo > 20000, true); // parte de los saldos iniciales
});

// --- Tarjeta BBVA ---------------------------------------------------------------

test('isBBVACardRows: distingue tarjeta (sin Fecha valor) de cuenta personal', async () => {
  const cardBytes = readFileSync(path.join(EXTRACTOS, 'bbva_tarjeta_ejemplo.xlsx'));
  const cardRows = await readSheetRows(cardBytes.buffer.slice(
    cardBytes.byteOffset, cardBytes.byteOffset + cardBytes.byteLength), 'Informe BBVA');
  assert.equal(isBBVACardRows(cardRows), true);
  const { bbva } = await loadSamples();
  const bbvaBytes = readFileSync(path.join(EXTRACTOS, 'bbva_personal_ejemplo.xlsx'));
  const bbvaRows = await readSheetRows(bbvaBytes.buffer.slice(
    bbvaBytes.byteOffset, bbvaBytes.byteOffset + bbvaBytes.byteLength), 'Informe BBVA');
  assert.equal(isBBVACardRows(bbvaRows), false);
});

test('parseBBVACard: categoria_banco, orden estable y abonos como devolucion', async () => {
  const { card } = await loadSamples();
  assert.equal(card.meta.banco, 'BBVA Tarjeta');
  assert.equal(card.txs.length, 12);
  for (let i = 1; i < card.txs.length; i++) {
    assert.ok(card.txs[i - 1].date <= card.txs[i].date);
  }
  const compra = card.txs.find((t) => t.concept === 'TIENDA ROPA SUR');
  assert.equal(compra.categoria_banco, 'Compras');
  assert.equal(compra.isReturn, false);
  const bono = card.txs.find((t) => t.concept === 'BONIFICACION PACK VIAJES');
  assert.equal(bono.isReturn, true);
  assert.equal(bono.amount, 15.00);
  const recibo = card.txs.find((t) => t.concept === 'RECIBO MES ANTERIOR');
  assert.equal(recibo.amount, 231.45);
  assert.equal(recibo.isReturn, false);
  assert.equal(recibo.categoria_banco, null);
  assert.equal(card.txs[0].balance, null);
});

test('matchCardReceipts: pareja con 7 dias y cruce de fin de ano', () => {
  const txs = [
    tx({ id: 1, accountId: 1, date: '2024-12-28', concept: 'Recibo tarjeta cr\u00e9dito', amount: -200.00 }),
    tx({ id: 2, accountId: 2, date: '2025-01-02', concept: 'RECIBO MES ANTERIOR', amount: 200.00 }),
    tx({ id: 3, accountId: 1, date: '2025-05-25', concept: 'Recibo tarjeta cr\u00e9dito', amount: -231.45 }),
    tx({ id: 4, accountId: 2, date: '2025-05-28', concept: 'RECIBO MES ANTERIOR', amount: 231.45 }),
    tx({ id: 5, accountId: 2, date: '2025-05-29', concept: 'RECIBO MES ANTERIOR', amount: 999.00 }),
  ];
  const pairs = matchCardReceipts(txs);
  assert.equal(pairs.length, 2);
  assert.deepEqual(pairs.map(([c, r]) => [c.id, r.id]), [[1, 2], [3, 4]]);
});

test('cardReceiptPairingWarnings: lista recibos y cargos sin pareja', () => {
  const txs = [
    tx({ id: 1, accountId: 1, date: '2025-05-25', concept: 'Recibo tarjeta cr\u00e9dito', amount: -231.45 }),
    tx({ id: 2, accountId: 2, date: '2025-05-28', concept: 'RECIBO MES ANTERIOR', amount: 231.45 }),
    tx({ id: 3, accountId: 1, date: '2025-04-25', concept: 'Recibo tarjeta cr\u00e9dito', amount: -198.30 }),
  ];
  const merged = txs.map((t) => ({ ...t }));
  for (const [c, r] of matchCardReceipts(merged)) { c.isPaired = true; r.isPaired = true; }
  const warns = cardReceiptPairingWarnings(merged);
  assert.equal(warns.length, 1);
  assert.ok(warns[0].includes('25/04/2025'));
  assert.ok(warns[0].includes('tarjeta'));
});

test('isReturn: el abono resta del gasto, no suma al ingreso', () => {
  const accounts = [{ id: 1, name: 'A', type: 'personal', initialBalance: 0, isCardAccount: false }];
  const txs = [
    tx({ date: '2025-05-02', concept: 'NOMINA', amount: 1000, category: 'N\u00f3mina' }),
    tx({ date: '2025-05-03', concept: 'COMPRA', amount: -200, category: 'Ropa' }),
    tx({ date: '2025-05-04', concept: 'DEVOLUCION', amount: 50, category: 'Ropa', isReturn: true }),
  ];
  const kpis = monthKPIs(txs, accounts, '2025-05');
  assert.equal(kpis.ingresos, 1000);
  assert.equal(kpis.gastos, 150);
  assert.equal(kpis.ahorro, 850);
  const donut = expensesByCategoryDetail(txs, '2025-05');
  const ropa = donut.find((d) => d.category === 'Ropa');
  assert.equal(ropa.gasto, 150);
});

test('huella sin solapamientos: reimportar un rango solapado no duplica', () => {
  const fileA = [
    tx({ date: '2025-05-01', concept: 'A', amount: -10 }),
    tx({ date: '2025-05-02', concept: 'B', amount: -20 }),
    tx({ date: '2025-05-03', concept: 'C', amount: -30 }),
    tx({ date: '2025-05-04', concept: 'D', amount: -40 }),
  ];
  assignFingerprints(7, fileA);
  const fileB = [fileA[2], fileA[3], tx({ date: '2025-05-05', concept: 'E', amount: -50 })];
  assignFingerprints(7, fileB);
  assert.equal(fileB[0].fingerprint, fileA[2].fingerprint);
  assert.equal(fileB[1].fingerprint, fileA[3].fingerprint);
  const existing = new Set(fileA.map((t) => t.fingerprint));
  const nuevos = fileB.filter((t) => !existing.has(t.fingerprint));
  assert.equal(nuevos.length, 1);
  assert.equal(nuevos[0].concept, 'E');
});

test('CARD_CATEGORY_MAP_DEFAULTS: las categorias sin asignar no existen', () => {
  assert.ok(CARD_CATEGORY_MAP_DEFAULTS['Ocio']);
  assert.ok(!('No categorizable' in CARD_CATEGORY_MAP_DEFAULTS));
  assert.ok(!('Pendiente de categorizar gastos' in CARD_CATEGORY_MAP_DEFAULTS));
  assert.ok(CARD_RECEIPT_CONCEPT === 'RECIBO MES ANTERIOR');
});

// --- Aprendizaje de categorias desde la tarjeta ---------------------------------

test('DEFAULT_CATEGORIES incluye Viajes, Compras y Hogar', () => {
  const names = DEFAULT_CATEGORIES.map(([n]) => n);
  for (const c of ['Viajes', 'Compras', 'Hogar']) assert.ok(names.includes(c));
});

test('normalizeMerchant: sin numeros ni signos, espacios unicos', () => {
  assert.equal(normalizeMerchant('MERCADONA 16165 MADRID'), 'MERCADONA MADRID');
  assert.equal(normalizeMerchant('  tienda-ropa, sur S.L.'), 'TIENDA ROPA SUR S L');
  assert.equal(normalizeMerchant('DIA 16165'), 'DIA');
});

test('applyRules: manual > tarjeta > generica, y prefijo >= 10 por truncado', () => {
  const rules = [
    { keyword: 'RESTAURANTE LA ESQUINA', field: 'all', category: 'Restauracion', kind: 'gasto', priority: 60, origin: 'tarjeta' },
    { keyword: 'MERCADONA', field: 'all', category: 'Supermercado', kind: 'gasto', priority: 100 },
  ];
  // Prefijo: CaixaBank trunca el nombre del comercio.
  const truncated = applyRules('HEREDEROS DE J CO', '', [
    { keyword: 'HEREDEROS DE J COLMENA', field: 'all', category: 'Otros gastos', kind: 'gasto', priority: 60, origin: 'tarjeta' },
  ]);
  assert.equal(truncated.category, 'Otros gastos');
  // Prefijo corto (< 10) no encaja.
  const short = applyRules('HEREDEROS', '', [
    { keyword: 'HEREDEROS DE J COLMENA', field: 'all', category: 'Otros gastos', kind: 'gasto', priority: 60, origin: 'tarjeta' },
  ]);
  assert.equal(short, null);
  // Manual (50) gana a tarjeta (60).
  const manualWins = applyRules('RESTAURANTE LA ESQUINA', '', [
    { keyword: 'RESTAURANTE LA ESQUINA', field: 'all', category: 'Ocio', kind: 'gasto', priority: 50 },
    ...rules,
  ]);
  assert.equal(manualWins.category, 'Ocio');
  // Tarjeta (60) gana a generica (100) por prefijo o inclusion.
  const cardWins = applyRules('TIENDA ROPA SUR S.A.', '', [
    { keyword: 'TIENDA ROPA SUR', field: 'all', category: 'Compras', kind: 'gasto', priority: 60, origin: 'tarjeta' },
    { keyword: 'TIENDA ROPA', field: 'all', category: 'Ropa', kind: 'gasto', priority: 100 },
  ]);
  assert.equal(cardWins.category, 'Compras');
  assert.equal(commonPrefixLen('HEREDEROS DE J CO', 'HEREDEROS DE J COLMENA'), 17);
});

test('cardMerchantSuggestions: agrupa por comercio y ordena por importe', async () => {
  const { card } = await loadSamples();
  const sug = cardMerchantSuggestions(card.txs);
  assert.ok(sug.length >= 5);
  // Ordenado por importe total ascendente (los totales son negativos).
  for (let i = 1; i < sug.length; i++) assert.ok(sug[i - 1].total <= sug[i].total);
  const rest = sug.find((s) => s.name === 'RESTAURANTE LA ESQUINA');
  assert.equal(rest.count, 1);
  assert.equal(rest.categoriaBanco, 'Ocio');
  assert.ok(!sug.some((s) => s.name === 'RECIBO MES ANTERIOR'));
  // Abonos excluidos.
  assert.ok(!sug.some((s) => s.name.includes('BONIFICACION')));
});

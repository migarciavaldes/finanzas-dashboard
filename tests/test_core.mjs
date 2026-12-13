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
  normalizeText, normalizeRuleText, parseDateEs, parseAmountEs, parseBalanceWithSuffix,
  validateBalanceChain, assignFingerprints, parseBBVARows, parseCaixaBank,
  cleanConcept, applyRules, categorizePending, postprocessCaixaReturns,
  detectLabelBased, findPairCandidates, monthKPIs, monthlySeries,
  expensesByCategoryDetail, balanceEvolution, balanceEvolutionTotal,
  DEFAULT_RULES, parseBBVACard, isBBVACardRows, matchCardReceipts,
  cardReceiptPairingWarnings, CARD_RECEIPT_CONCEPT, CARD_CATEGORY_MAP_DEFAULTS, accountEffectiveInitial, liquidityAt, expensesByCategoryRange,
  monthlyGastoSeries, merchantLabel, merchantLabelMatches, topMerchants,
  normalizeMerchant, cardMerchantSuggestions, commonPrefixLen, DEFAULT_CATEGORY_DEFS,
  categoryKinds, classifyTx, isPendingTx, effectiveFlows, resolveBankCategory,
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
  assert.equal(m.category, 'Nómina');
  assert.equal(applyRules('PAG NOMINAS', 'MARIA', DEFAULT_RULES).category, 'Personal doméstico');
  assert.equal(applyRules('TGSS.COTIZACION', '', DEFAULT_RULES).category, 'Personal doméstico');
  const com = applyRules('Comisión', 'MANTENIMIENTO', DEFAULT_RULES);
  assert.equal(com.category, 'Comisiones bancarias');
  assert.equal(com.isFixed, 1);
});

test('motor de reglas: palabra completa, prefijo con * y modo por formato', () => {
  const alimentacion = (kw) => ({ keyword: kw, field: 'all', category: 'Alimentación', kind: 'variable', priority: 70 });
  // Sin '*': palabra o frase completa (DIETA no encaja con DIA).
  assert.equal(applyRules('DIETA', '', [alimentacion('DIA')]), null);
  assert.equal(applyRules('MERCADONA DIA', '', [alimentacion('DIA')]).category, 'Alimentación');
  // Con '*' final: inicio de palabra.
  assert.equal(applyRules('AGENCIA ESTATAL DE TRIBUTACION', '',
    [{ keyword: 'AGENCIA ESTATAL*', field: 'all', category: 'Impuestos', priority: 70 }]).category,
    'Impuestos');
  assert.equal(applyRules('AGENCIA TRIBUTARIA X', '',
    [{ keyword: 'AGENCIA ESTATAL*', field: 'all', category: 'Impuestos', priority: 70 }]), null);
  // Normalizacion: sin digitos ni signos, con caracteres rotos reparados.
  assert.equal(normalizeRuleText('DIA 16165'), 'DIA');
  assert.equal(normalizeRuleText('H&M'), 'H M');
  assert.equal(applyRules('H&M MADRID', '', [{ keyword: 'H&M', field: 'all', category: 'Compras', priority: 70 }]).category, 'Compras');
  // BBVA cuenta (mode all) busca en Concepto+Movimiento; CaixaBank y tarjeta
  // (mode concepto) solo en Concepto.
  const etiqueta = { keyword: 'GASTO SEMANA', field: 'all', category: 'Traspasos internos', priority: 70 };
  assert.equal(applyRules('Transferencia realizada', 'GASTO SEMANA', [etiqueta], 'all').category, 'Traspasos internos');
  assert.equal(applyRules('Transferencia realizada', 'GASTO SEMANA', [etiqueta], 'concepto'), null);
  // Orden: a igual prioridad gana la primera; por prioridad gana la menor.
  const orden = [
    { keyword: 'SUPER*', field: 'all', category: 'Primera', priority: 70 },
    { keyword: 'SUPERMERCADO', field: 'all', category: 'Segunda', priority: 70 },
  ];
  assert.equal(applyRules('SUPERMERCADO CONSUM', '', orden).category, 'Primera');
});

test('categorizePending + devoluciones heredan categoria', () => {
  const txs = [
    tx({ concept: 'PAGO CON TARJETA', detail: '', amount: -38.20, date: '2025-05-24' }),
    tx({ concept: 'DEVOLUCION COMPRA', detail: '', amount: 38.20, date: '2025-05-23' }),
    tx({ concept: 'MERCADONA MADRID', amount: -92.10 }),
  ];
  categorizePending(txs, DEFAULT_RULES);
  postprocessCaixaReturns(txs);
  assert.equal(txs[2].category, 'Alimentación');
  // La devolucion copia la categoria del cargo si este tiene categoria; aqui
  // el cargo no encaja en reglas, asi que queda sin categoria.
  assert.equal(txs[0].category, null);
  const conCategoria = [
    tx({ concept: 'MERCADONA', amount: -38.20, date: '2025-05-20', category: null }),
    tx({ concept: 'DEVOLUCION COMPRA', amount: 38.20, date: '2025-05-23', category: null }),
  ];
  categorizePending(conCategoria, DEFAULT_RULES);
  postprocessCaixaReturns(conCategoria);
  assert.equal(conCategoria[0].category, 'Alimentación');
  assert.equal(conCategoria[1].category, 'Alimentación');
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
  const categories = DEFAULT_CATEGORY_DEFS.map((d, i) => (
    { id: i + 1, name: d.name, group: d.group, kind: d.kind, jsonId: d.jsonId || null }));
  const sets = [bbva.txs, caixaP.txs, caixaC.txs];
  sets.forEach((s, i) => categorizePending(s, DEFAULT_RULES, i === 0 ? 'all' : 'concepto'));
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

  const kpis = monthKPIs(all, accounts, '2025-05', categories);
  assert.equal(kpis.ingresos.toFixed(2), '5030.60');
  // Los candidatos a traspaso sin pareja (GASTO SEMANA, MUEBLES DEL ESTE,
  // TRASPASO PROPIO) cuentan como gasto hasta confirmarse la pareja.
  assert.equal(kpis.gastos.toFixed(2), '5069.60');
  assert.equal(kpis.ahorro.toFixed(2), '-39.00');
  assert.equal(kpis.traspasosMes.toFixed(2), '400.00'); // solo la pareja -400/+400
  assert.ok(kpis.mesesColchon > 10);

  const kinds = categoryKinds(categories);
  const series = monthlySeries(all.filter((t) => !t.isPaired), kinds);
  assert.equal(series.length, 3);
  const donut = expensesByCategoryDetail(
    all.filter((t) => !t.isPaired), '2025-05', kinds);
  assert.ok(donut.length >= 8);
  assert.equal(donut[0].category, 'Personal doméstico'); // PAG NOMINAS 950 + TGSS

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

test('evolucion del saldo: se ancla en el extracto aunque el saldo inicial sea 0', () => {
  const account = { id: 1, name: 'A', type: 'personal', initialBalance: 0, isCardAccount: false };
  const txs = [
    tx({ id: 1, accountId: 1, date: '2025-05-01', amount: -100, balance: 900 }),
    tx({ id: 2, accountId: 1, date: '2025-05-02', amount: -50, balance: 850 }),
    tx({ id: 3, accountId: 1, date: '2025-05-03', amount: 20, balance: 870 }),
  ];
  // Saldo inicial real: 1000 (900 - (-100)); la cuenta tiene 0 guardado.
  const evo = balanceEvolutionTotal(txs, [account]);
  assert.equal(evo[evo.length - 1].saldo, 870);
  assert.equal(evo[0].saldo, 900);
  assert.equal(accountEffectiveInitial(txs, account), 1000);
  // La liquidez usa el saldo del extracto, igual que la grafica.
  assert.equal(liquidityAt(txs, [account], '2025-05'), 870);
  // Antes del primer movimiento: saldo inicial efectivo, no el guardado.
  assert.equal(liquidityAt(txs, [account], '2025-04'), 1000);
});

test('evolucion del saldo sin saldos en el extracto: usa el saldo inicial', () => {
  const account = { id: 1, name: 'A', type: 'tarjeta', initialBalance: 0, isCardAccount: true };
  const txs = [
    tx({ id: 1, accountId: 1, date: '2025-05-01', amount: -30, balance: null }),
    tx({ id: 2, accountId: 1, date: '2025-05-02', amount: -12, balance: null }),
  ];
  const evo = balanceEvolutionTotal(txs, [account]);
  assert.equal(evo[evo.length - 1].saldo, -42);
  assert.equal(accountEffectiveInitial(txs, account), 0);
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

test('CARD_CATEGORY_MAP_DEFAULTS: valores como jsonId y sin cola', () => {
  const categories = DEFAULT_CATEGORY_DEFS.map((d, i) => (
    { id: i + 1, name: d.name, group: d.group, kind: d.kind, jsonId: d.jsonId || null }));
  assert.equal(resolveBankCategory('Ocio', CARD_CATEGORY_MAP_DEFAULTS, categories), 'Ocio, deporte y hobbies');
  assert.equal(resolveBankCategory('Salud y belleza', CARD_CATEGORY_MAP_DEFAULTS, categories), 'Salud y cuidado personal');
  assert.ok(!('No categorizable' in CARD_CATEGORY_MAP_DEFAULTS));
  assert.ok(!('Pendiente de categorizar gastos' in CARD_CATEGORY_MAP_DEFAULTS));
  assert.equal(resolveBankCategory('No categorizable', CARD_CATEGORY_MAP_DEFAULTS, categories), null);
  assert.equal(CARD_RECEIPT_CONCEPT === 'RECIBO MES ANTERIOR', true);
});

// --- Categorias: tipos y traspasos sin pareja ------------------------------------

test('DEFAULT_CATEGORY_DEFS incluye tipos ahorro, neutra y los grupos', () => {
  const byId = new Map(DEFAULT_CATEGORY_DEFS.filter((d) => d.jsonId).map((d) => [d.jsonId, d]));
  assert.equal(byId.get('inversion').kind, 'ahorro');
  assert.equal(byId.get('traspasos').kind, 'neutra');
  assert.equal(byId.get('alimentacion').group, 'Necesidades');
  assert.equal(byId.get('por_clasificar').kind, 'variable');
});

test('classifyTx: ahorro no es gasto, abono resta, neutra sin pareja cuenta', () => {
  const kinds = categoryKinds(DEFAULT_CATEGORY_DEFS.map((d) => (
    { name: d.name, kind: d.kind, jsonId: d.jsonId })));
  // Ahorro e inversion: excluido de ingresos y gastos.
  assert.equal(classifyTx(tx({ amount: -200, category: 'Ahorro e inversión' }), kinds), 'ahorro');
  assert.equal(classifyTx(tx({ amount: 200, category: 'Ahorro e inversión' }), kinds), 'ahorro');
  // Abono en categoria de gasto: resta del gasto.
  assert.equal(classifyTx(tx({ amount: 30, category: 'Alimentación' }), kinds), 'gasto');
  // Ingreso clasificado como ingreso.
  assert.equal(classifyTx(tx({ amount: 1000, category: 'Nómina' }), kinds), 'ingreso');
  // Traspasos internos sin pareja: cuenta por su signo (por clasificar).
  assert.equal(classifyTx(tx({ amount: -250, category: 'Traspasos internos' }), kinds), 'gasto');
  assert.equal(classifyTx(tx({ amount: 250, category: 'Traspasos internos' }), kinds), 'ingreso');
  // Pago de tarjeta sin pareja: excluido como traspaso a la espera.
  assert.equal(classifyTx(tx({ amount: 231.45, isInternal: true,
    concept: 'RECIBO MES ANTERIOR', category: 'Traspasos internos' }), kinds), 'traspaso');
  // Sin categoria: por su signo.
  assert.equal(classifyTx(tx({ amount: -50, category: null }), kinds), 'gasto');
  assert.equal(classifyTx(tx({ amount: 50, category: null }), kinds), 'ingreso');
});

test('expensesByCategoryRange: agrega meses del rango con abonos y traspasos', () => {
  const kinds = categoryKinds(DEFAULT_CATEGORY_DEFS.map((d) => (
    { name: d.name, kind: d.kind, jsonId: d.jsonId })));
  const txs = [
    tx({ id: 1, date: '2025-04-10', amount: -100, category: 'Alimentación' }),
    tx({ id: 2, date: '2025-05-10', amount: -50, category: 'Alimentación' }),
    tx({ id: 3, date: '2025-05-11', amount: -30, category: 'Alimentación' }),
    tx({ id: 4, date: '2025-05-12', amount: 20, category: 'Alimentación' }), // abono: resta
    tx({ id: 5, date: '2025-05-13', amount: -40, category: 'Transporte y vehículo' }),
    tx({ id: 6, date: '2025-05-14', amount: -300, category: 'Traspasos internos' }), // sin pareja: gasto "Por clasificar"
    tx({ id: 7, date: '2025-05-15', amount: -70, category: 'Ahorro e inversión' }), // ahorro: no es gasto
    tx({ id: 8, date: '2025-06-10', amount: -999, category: 'Alimentación' }), // fuera del rango
  ];
  const mayo = expensesByCategoryDetail(txs, '2025-05', kinds);
  assert.equal(mayo.find((d) => d.category === 'Alimentación').gasto, 60); // 50 + 30 - 20
  const rango = expensesByCategoryRange(txs, ['2025-04', '2025-05'], kinds);
  assert.equal(rango.find((d) => d.category === 'Alimentación').gasto, 160); // 100 + 60
  const transp = rango.find((d) => d.category === 'Transporte y vehículo');
  assert.equal(transp.gasto, 40);
  const sinPareja = rango.find((d) => d.category === 'Por clasificar');
  assert.equal(sinPareja.gasto, 300);
  assert.ok(!rango.some((d) => d.category === 'Traspasos internos'));
  assert.ok(!rango.some((d) => d.category === 'Ahorro e inversión'));
});

test('evolucion por categoria y comercio: serie mensual y top comercios', () => {
  const kinds = categoryKinds(DEFAULT_CATEGORY_DEFS.map((d) => (
    { name: d.name, kind: d.kind, jsonId: d.jsonId })));
  const txs = [
    tx({ id: 1, date: '2025-03-05', concept: 'Compra con tarjeta', detail: 'AMAZON MKTPLACE PMTS', amount: -30, category: 'Compras (ropa, online, otros)' }),
    tx({ id: 2, date: '2025-04-05', concept: 'AMAZON ES', detail: '', amount: -20, category: 'Compras (ropa, online, otros)' }),
    tx({ id: 3, date: '2025-04-06', concept: 'AMAZON PRIME', detail: '', amount: -5, category: 'Suscripciones y servicios digitales' }),
    tx({ id: 4, date: '2025-05-05', concept: 'WWW AMAZON ES', detail: '', amount: -10, category: 'Compras (ropa, online, otros)' }),
    tx({ id: 5, date: '2025-05-06', concept: 'COMPRA PEDIDO', detail: 'CAMAZON SL', amount: -40, category: 'Compras (ropa, online, otros)' }),
  ];
  const meses = ['2025-03', '2025-04', '2025-05'];
  const esAmazon = (t) => merchantLabelMatches(merchantLabel(t), 'AMAZON');
  const serie = monthlyGastoSeries(txs, meses, kinds, esAmazon);
  // Abril suma 20 + 5: AMAZON PRIME tambien encaja con la busqueda AMAZON.
  assert.deepEqual(serie.map((p) => p.gasto), [30, 25, 10]); // CAMAZON no encaja
  const top = topMerchants(txs, meses, kinds, esAmazon, 10);
  assert.deepEqual(top.map((g) => g.name),
    ['AMAZON MKTPLACE PMTS', 'AMAZON ES', 'WWW AMAZON ES', 'AMAZON PRIME']);
  // Cada movimiento conserva su categoria: Prime sale como Suscripciones.
  const prime = top.find((g) => g.name === 'AMAZON PRIME');
  assert.deepEqual(prime.categories, ['Suscripciones y servicios digitales']);
  assert.deepEqual(prime.count, 1);
  assert.deepEqual(prime.total, 5);
  const todoCat = monthlyGastoSeries(txs, meses, kinds,
    (t) => t.category === 'Compras (ropa, online, otros)');
  assert.deepEqual(todoCat.map((p) => p.gasto), [30, 20, 50]); // 40 de CAMAZON incluido
});

test('isPendingTx y effectiveFlows: cola y exclusion solo de parejas', () => {
  const kinds = categoryKinds(DEFAULT_CATEGORY_DEFS.map((d) => (
    { name: d.name, kind: d.kind, jsonId: d.jsonId })));
  const accounts = [
    { id: 1, name: 'A', type: 'personal', initialBalance: 0, isCardAccount: false },
    { id: 2, name: 'B', type: 'personal', initialBalance: 0, isCardAccount: false },
  ];
  const txs = [
    tx({ id: 1, accountId: 1, amount: -400, category: 'Traspasos internos', isInternal: true, isPaired: true }),
    tx({ id: 2, accountId: 2, amount: 400, category: 'Traspasos internos', isInternal: true, isPaired: true }),
    tx({ id: 3, accountId: 1, amount: -450, category: 'Traspasos internos', isInternal: true }),
    tx({ id: 4, accountId: 1, amount: -30, category: 'Alimentación' }),
    tx({ id: 5, accountId: 1, amount: -20, category: null }),
  ];
  const flows = effectiveFlows(txs, accounts);
  // Las parejas se excluyen del flujo; los candidatos sin pareja NO.
  assert.equal(flows.length, 3);
  assert.equal(isPendingTx(txs[2], kinds), true); // traspaso sin pareja -> cola
  assert.equal(isPendingTx(txs[3], kinds), false);
  assert.equal(isPendingTx(txs[4], kinds), true);
  assert.equal(isPendingTx(txs[0], kinds), false);
});

test('findPairCandidates: los candidatos por etiqueta SI se emparejan', () => {
  const txs = [
    tx({ id: 1, accountId: 1, date: '2025-05-05', amount: -450, concept: 'Transferencia realizada', detail: 'GASTO SEMANA', isInternal: true }),
    tx({ id: 2, accountId: 2, date: '2025-05-06', amount: 450, concept: 'TRANSFERENCIAS RECIBIDAS' }),
  ];
  const { clear } = findPairCandidates(txs, []);
  assert.equal(clear.length, 1);
  assert.deepEqual([clear[0][0].id, clear[0][1].id], [1, 2]);
});

test('mes con ahorro e inversion: el KPI no lo cuenta como gasto', () => {
  const accounts = [{ id: 1, name: 'A', type: 'personal', initialBalance: 0, isCardAccount: false }];
  const categories = DEFAULT_CATEGORY_DEFS.map((d, i) => (
    { id: i + 1, name: d.name, group: d.group, kind: d.kind, jsonId: d.jsonId || null }));
  const txs = [
    tx({ date: '2025-05-02', concept: 'NOMINA', amount: 2000, category: 'Nómina' }),
    tx({ date: '2025-05-03', concept: 'KRAKEN EXCHANGE', amount: -300, category: 'Ahorro e inversión' }),
    tx({ date: '2025-05-04', concept: 'MERCADONA', amount: -100, category: 'Alimentación' }),
  ];
  const kpis = monthKPIs(txs, accounts, '2025-05', categories);
  assert.equal(kpis.gastos, 100);
  assert.equal(kpis.ingresos, 2000);
  assert.equal(kpis.ahorro, 1900);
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

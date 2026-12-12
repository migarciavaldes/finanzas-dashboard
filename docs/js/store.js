/**
 * store.js — Persistencia en IndexedDB (datos en el telefono, nunca fuera).
 *
 * Almacenes: accounts, transactions, rules, categories, labels, decisions,
 * meta (ajustes sueltos). Todo con promesas; sin librerias externas.
 */

'use strict';

import { normalizeText } from './core.js';

const DB_NAME = 'finanzas-hogar';
const DB_VERSION = 2;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of ['accounts', 'transactions', 'rules', 'categories',
        'labels', 'decisions', 'batches']) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(result && result.__value !== undefined ? result.__value : result);
    t.onerror = () => reject(t.error);
  }));
}

function reqToValue(request) {
  // Envuelve un IDBRequest para recuperar su resultado al completar la transaccion.
  const wrapper = { __value: undefined };
  request.onsuccess = () => { wrapper.__value = request.result; };
  return wrapper;
}

// --- Genericos ---------------------------------------------------------------

export async function getAll(storeName) {
  return (await tx(storeName, 'readonly', (s) => reqToValue(s.getAll()))) || [];
}

export async function put(storeName, obj) {
  return tx(storeName, 'readwrite', (s) => s.put(obj));
}

export async function putMany(storeName, objs) {
  return tx(storeName, 'readwrite', (s) => {
    for (const obj of objs) s.put(obj);
    return null;
  });
}

export async function del(storeName, id) {
  return tx(storeName, 'readwrite', (s) => s.delete(id));
}

export async function clear(storeName) {
  return tx(storeName, 'readwrite', (s) => s.clear());
}

// --- IDs ---------------------------------------------------------------------

export async function nextId(storeName) {
  const all = await getAll(storeName);
  return all.reduce((max, o) => Math.max(max, o.id || 0), 0) + 1;
}

// --- Cuentas -------------------------------------------------------------------

export async function listAccounts() {
  return (await getAll('accounts')).sort((a, b) => a.name.localeCompare(b.name));
}

export async function createAccount({ name, bank, iban = null, type = 'personal',
  holders = '', initialBalance = 0, isCardAccount = false, columnMapping = {},
  owner = '', format = '' }) {
  const account = {
    id: await nextId('accounts'), name, bank, iban, type, holders,
    initialBalance, isCardAccount, columnMapping, owner, format,
  };
  await put('accounts', account);
  return account;
}

export async function ensureSeedData() {
  const { DEFAULT_CATEGORY_DEFS, DEFAULT_RULES } = await import('./core.js');
  const normName = (s) => normalizeText(s);
  const cats = await getAll('categories');
  if (!cats.length) {
    await putMany('categories', DEFAULT_CATEGORY_DEFS.map((c, i) => ({ id: i + 1, ...c })));
  } else {
    // Migracion: tipo nuevo (ingreso/fijo/variable/ahorro/neutra) y categorias
    // nuevas de esta version, sin tocar ids ni nombres existentes.
    for (const c of cats) {
      const kind = c.kind === 'ingreso' ? 'ingreso'
        : c.kind === 'gasto' ? (c.isFixed ? 'fijo' : 'variable')
        : (c.kind || 'variable');
      if (kind !== c.kind || !c.group) {
        await put('categories', {
          ...c, kind,
          group: c.group || (kind === 'ingreso' ? 'Ingresos' : 'Otros'),
        });
      }
    }
    const existing = new Set((await getAll('categories')).map((c) => normName(c.name)));
    let nextCat = await nextId('categories');
    for (const def of DEFAULT_CATEGORY_DEFS) {
      if (!existing.has(normName(def.name))) {
        await put('categories', { id: nextCat++, ...def });
      }
    }
  }
  if (!(await getAll('rules')).length) {
    await putMany('rules', DEFAULT_RULES.map((r, i) => ({ id: i + 1, ...r })));
  }
  // Solo conceptos genericos de los bancos. Las etiquetas personales de
  // traspaso se anaden desde Ajustes y viven unicamente en este navegador.
  if (!(await getAll('labels')).length) {
    const GENERIC_TRANSFER_LABELS = [
      ['TRASPASO PROPIO', 'concepto'], ['TRASPASOS PROPIOS', 'concepto'],
      ['TRANSF. A SU FAVOR', 'concepto'],
    ];
    await putMany('labels', GENERIC_TRANSFER_LABELS.map(([label, field], i) => (
      { id: i + 1, label, treatment: 'interno', field })));
  }
  const accounts = await getAll('accounts');
  if (!accounts.some((a) => a.isCardAccount)) {
    await createAccount({
      name: 'Tarjeta de crédito (BBVA)', bank: 'BBVA', iban: null,
      type: 'tarjeta', holders: '', initialBalance: 0, isCardAccount: true,
    });
  }
}

// --- Movimientos -------------------------------------------------------------

export async function listTransactions() {
  const all = await getAll('transactions');
  return all.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id));
}

export async function listTransactionsOfAccount(accountId) {
  return (await listTransactions()).filter((t) => t.accountId === accountId);
}

/** Guarda movimientos omitiendo duplicados por huella (por cuenta) y crea
 * un lote de importacion que permite deshacer. Devuelve {inserted, skipped, batchId}. */
export async function saveTransactions(accountId, txs, sourceFile) {
  const { assignFingerprints } = await import('./core.js');
  assignFingerprints(accountId, txs);
  const existing = new Set(
    (await listTransactionsOfAccount(accountId)).map((t) => t.fingerprint));
  const toInsert = [];
  let skipped = 0;
  for (const t of txs) {
    if (existing.has(t.fingerprint)) { skipped++; continue; }
    existing.add(t.fingerprint);
    toInsert.push({ ...t, accountId, sourceFile });
  }
  const batchId = await nextId('batches');
  await put('batches', {
    id: batchId, importedAt: new Date().toISOString(),
    accountId, fileName: sourceFile || 'import', count: toInsert.length,
  });
  let next = await nextId('transactions');
  await putMany('transactions', toInsert.map((t) => ({ id: next++, batchId, ...t })));
  return { inserted: toInsert.length, skipped, batchId };
}

/** Deshace una importacion: elimina los movimientos del lote, los
 * emparejamientos que esos movimientos tenian y el propio lote. */
export async function undoBatch(batchId) {
  const batchTxs = (await getAll('transactions')).filter((t) => t.batchId === batchId);
  const ids = new Set(batchTxs.map((t) => t.id));
  const decisions = (await getAll('decisions'))
    .filter((d) => ids.has(d.txOutId) || ids.has(d.txInId));
  for (const d of decisions) {
    await del('decisions', d.id);
    for (const otherId of [d.txOutId, d.txInId]) {
      if (!ids.has(otherId)) {
        const other = (await getAll('transactions')).find((t) => t.id === otherId);
        if (other && other.isPaired) await put('transactions', { ...other, isPaired: false });
      }
    }
  }
  for (const t of batchTxs) await del('transactions', t.id);
  await del('batches', batchId);
  return batchTxs.length;
}

/** Elimina una cuenta y todo lo que depende de ella (movimientos, lotes,
 * decisiones y marcas de pareja de sus contrapartes). */
export async function deleteAccountCascade(accountId) {
  const accountTxs = (await getAll('transactions')).filter((t) => t.accountId === accountId);
  const ids = new Set(accountTxs.map((t) => t.id));
  const decisions = (await getAll('decisions'))
    .filter((d) => ids.has(d.txOutId) || ids.has(d.txInId));
  for (const d of decisions) {
    await del('decisions', d.id);
    for (const otherId of [d.txOutId, d.txInId]) {
      if (!ids.has(otherId)) {
        const other = (await getAll('transactions')).find((t) => t.id === otherId);
        if (other && other.isPaired) await put('transactions', { ...other, isPaired: false });
      }
    }
  }
  for (const t of accountTxs) await del('transactions', t.id);
  for (const b of (await getAll('batches')).filter((x) => x.accountId === accountId)) {
    await del('batches', b.id);
  }
  await del('accounts', accountId);
  return accountTxs.length;
}

export async function updateTransaction(id, fields) {
  const all = await getAll('transactions');
  const txObj = all.find((t) => t.id === id);
  if (!txObj) return;
  await put('transactions', { ...txObj, ...fields });
}

// --- Copia de seguridad ------------------------------------------------------

export async function getMeta(key) {
  return (await tx('meta', 'readonly', (s) => reqToValue(s.get(key)))) ?? null;
}

export async function setMeta(key, value) {
  return tx('meta', 'readwrite', (s) => { s.put(value, key); return null; });
}

/** Exporta todo a un objeto JSON serializable y recuerda la fecha. */
export async function exportBackup() {
  const data = { version: 2, exportedAt: new Date().toISOString(), stores: {} };
  for (const name of ['accounts', 'transactions', 'rules', 'categories', 'labels',
    'decisions', 'batches']) {
    data.stores[name] = await getAll(name);
  }
  data.meta = { cardCategoryMap: await getMeta('cardCategoryMap') };
  await setMeta('lastExportAt', data.exportedAt);
  return data;
}

/** Dias desde la ultima copia exportada (null si nunca). */
export async function daysSinceLastBackup() {
  const last = await getMeta('lastExportAt');
  if (!last) return null;
  return Math.floor((Date.now() - Date.parse(last)) / 86400000);
}

/** Importa una copia de seguridad: reemplaza el contenido de los almacenes. */
export async function importBackup(data) {
  if (!data || !data.stores) throw new Error('Copia de seguridad no valida.');
  for (const name of ['accounts', 'transactions', 'rules', 'categories', 'labels',
    'decisions', 'batches']) {
    await clear(name);
    await putMany(name, data.stores[name] || []);
  }
  if (data.meta && data.meta.cardCategoryMap) {
    await setMeta('cardCategoryMap', data.meta.cardCategoryMap);
  }
}

// --- Configuracion (Ajustes -> Importar configuracion) -----------------------

/**
 * Fusiona una configuracion {cuentas, etiquetas_traspaso, categorias, reglas,
 * mapa_categoria_banco} con lo existente, sin duplicar:
 * - cuentas: por IBAN (normalizado) o por nombre+banco (se actualizan).
 * - etiquetas: por texto (se actualiza el tratamiento).
 * - categorias: por nombre (o jsonId); crea las que falten y actualiza
 *   grupo/tipo de las existentes.
 * - reglas: patron + categoria; solo se anaden las que no existan ya con el
 *   mismo patron normalizado y la misma categoria (origen 'json', prioridad
 *   70: debajo de las manuales y de las de la tarjeta).
 * - mapa_categoria_banco: fusiona sobre meta 'cardCategoryMap', resolviendo
 *   los ids de categoria a nombres cuando el JSON trae "categorias".
 * Devuelve un resumen con contadores de cada bloque.
 */
export async function mergeConfiguration(config) {
  if (!config || typeof config !== 'object') throw new Error('Configuracion no valida.');
  const normIban = (s) => (s || '').replace(/\s+/g, '').toUpperCase();
  const summary = {
    cuentasCreadas: 0, cuentasActualizadas: 0,
    etiquetasAnadidas: 0, etiquetasActualizadas: 0,
    categoriasCreadas: 0, categoriasActualizadas: 0,
    reglasAnadidas: 0, reglasOmitidas: 0, mapaActualizados: 0,
  };

  // Categorias primero: las reglas y el mapa necesitan resolver sus ids.
  const idToName = new Map();
  let cats = await getAll('categories');
  for (const c of config.categorias || []) {
    if (!c || !c.nombre) continue;
    const kind = ['ingreso', 'fijo', 'variable', 'ahorro', 'neutra'].includes(c.tipo)
      ? c.tipo : 'variable';
    const incoming = {
      name: String(c.nombre), group: String(c.grupo || ''), kind,
      jsonId: c.id != null ? String(c.id) : null,
    };
    if (incoming.jsonId) idToName.set(incoming.jsonId, incoming.name);
    const existing = cats.find((x) => normalizeText(x.name) === normalizeText(incoming.name)) ||
      (incoming.jsonId ? cats.find((x) => x.jsonId === incoming.jsonId) : null);
    if (existing) {
      await put('categories', {
        ...existing,
        group: incoming.group || existing.group || '',
        kind: incoming.kind,
        jsonId: incoming.jsonId || existing.jsonId || null,
      });
      summary.categoriasActualizadas++;
    } else {
      await put('categories', { id: await nextId('categories'), ...incoming });
      summary.categoriasCreadas++;
    }
  }
  cats = await getAll('categories');
  const resolveCategoryId = (id) => idToName.get(String(id)) ||
    cats.find((c) => c.jsonId === String(id))?.name || null;

  for (const c of config.cuentas || []) {
    if (!c || !c.nombre) continue;
    const incoming = {
      name: String(c.nombre), bank: String(c.banco || '-'),
      type: ['personal', 'comun', 'ahorro', 'tarjeta'].includes(c.tipo) ? c.tipo : 'personal',
      owner: String(c.propietario || ''), format: String(c.formato || ''),
      iban: c.iban ? normIban(c.iban) : null,
      holders: String(c.titulares || ''),
      initialBalance: Number(c.saldo_inicial) || 0,
    };
    const accounts = await getAll('accounts');
    const existing = incoming.iban
      ? accounts.find((a) => normIban(a.iban) === incoming.iban)
      : accounts.find((a) => a.name.toLowerCase() === incoming.name.toLowerCase() && a.bank === incoming.bank);
    if (existing) {
      await put('accounts', { ...existing, ...incoming, id: existing.id, isCardAccount: existing.isCardAccount || incoming.type === 'tarjeta' });
      summary.cuentasActualizadas++;
    } else {
      await createAccount({
        name: incoming.name, bank: incoming.bank, iban: incoming.iban,
        type: incoming.type, holders: incoming.holders,
        initialBalance: incoming.initialBalance,
        owner: incoming.owner, format: incoming.format,
        isCardAccount: incoming.type === 'tarjeta',
      });
      summary.cuentasCreadas++;
    }
  }

  for (const e of config.etiquetas_traspaso || []) {
    if (!e || !e.texto) continue;
    const label = String(e.texto).trim().toUpperCase();
    if (!label) continue;
    const treatment = e.tratamiento === 'gasto' ? 'gasto' : 'interno';
    const labels = await getAll('labels');
    const existing = labels.find((l) => String(l.label).trim().toUpperCase() === label);
    if (existing) {
      await put('labels', { ...existing, treatment });
      summary.etiquetasActualizadas++;
    } else {
      await put('labels', {
        id: labels.reduce((m, l) => Math.max(m, l.id), 0) + 1,
        label, treatment, field: 'all',
      });
      summary.etiquetasAnadidas++;
    }
  }

  // Reglas del JSON: patron por movimiento, evaluadas en orden dentro de su
  // bloque y con prioridad 70 (manual 50 y tarjeta 60 ganan).
  for (const r of config.reglas || []) {
    if (!r || !Array.isArray(r.contiene)) continue;
    const categoryName = resolveCategoryId(r.categoria) ||
      (cats.find((c) => normalizeText(c.name) === normalizeText(String(r.categoria || ''))) || {}).name ||
      null;
    if (!categoryName) { summary.reglasOmitidas += r.contiene.length; continue; }
    const cat = cats.find((c) => c.name === categoryName);
    const kind = cat ? cat.kind : 'variable';
    const rules = await getAll('rules');
    for (const pattern of r.contiene) {
      const kw = String(pattern || '').trim();
      if (!kw) continue;
      const dup = rules.find((x) => x.origin === 'json' &&
        normalizeText(x.keyword) === normalizeText(kw) && x.category === categoryName);
      if (dup) { summary.reglasOmitidas++; continue; }
      const rule = {
        id: rules.reduce((m, x) => Math.max(m, x.id), 0) + 1,
        keyword: kw, field: 'all', category: categoryName, kind,
        isFixed: kind === 'fijo' ? 1 : 0,
        priority: 70, origin: 'json', pattern: true,
      };
      await put('rules', rule);
      rules.push(rule);
      summary.reglasAnadidas++;
    }
  }

  // Mapa categoria BBVA -> categoria propia (ids resueltos a nombres).
  if (config.mapa_categoria_banco && typeof config.mapa_categoria_banco === 'object') {
    const current = (await getMeta('cardCategoryMap')) || {};
    for (const [bankCat, target] of Object.entries(config.mapa_categoria_banco)) {
      const resolved = resolveCategoryId(target) || String(target);
      if (current[bankCat] !== resolved) summary.mapaActualizados++;
      current[bankCat] = resolved;
    }
    await setMeta('cardCategoryMap', current);
  }
  return summary;
}

// --- Almacenamiento persistente ---------------------------------------------

/** Pide almacenamiento persistente para que el navegador no borre los datos. */
export async function requestPersistentStorage() {
  if (!navigator.storage || !navigator.storage.persist) return false;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function persistentStorageStatus() {
  if (!navigator.storage || !navigator.storage.persisted) return { supported: false };
  let persisted = false;
  let usage = null, quota = null;
  try { persisted = await navigator.storage.persisted(); } catch { /* ignora */ }
  try {
    if (navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      usage = est.usage; quota = est.quota;
    }
  } catch { /* ignora */ }
  return { supported: true, persisted, usage, quota };
}

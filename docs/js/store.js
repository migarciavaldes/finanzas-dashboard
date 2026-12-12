/**
 * store.js — Persistencia en IndexedDB (datos en el telefono, nunca fuera).
 *
 * Almacenes: accounts, transactions, rules, categories, labels, decisions,
 * meta (ajustes sueltos). Todo con promesas; sin librerias externas.
 */

'use strict';

const DB_NAME = 'finanzas-hogar';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of ['accounts', 'transactions', 'rules', 'categories',
        'labels', 'decisions']) {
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
  holders = '', initialBalance = 0, isCardAccount = false, columnMapping = {} }) {
  const account = {
    id: await nextId('accounts'), name, bank, iban, type, holders,
    initialBalance, isCardAccount, columnMapping,
  };
  await put('accounts', account);
  return account;
}

export async function ensureSeedData() {
  const { DEFAULT_CATEGORIES, DEFAULT_RULES } = await import('./core.js');
  if (!(await getAll('categories')).length) {
    await putMany('categories', DEFAULT_CATEGORIES.map(([name, kind, isFixed], i) => (
      { id: i + 1, name, kind, isFixed })));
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

/** Guarda movimientos omitiendo duplicados por huella (por cuenta).
 * Devuelve {inserted, skipped}. */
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
  let next = await nextId('transactions');
  await putMany('transactions', toInsert.map((t) => ({ id: next++, ...t })));
  return { inserted: toInsert.length, skipped };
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
  const data = { version: 1, exportedAt: new Date().toISOString(), stores: {} };
  for (const name of ['accounts', 'transactions', 'rules', 'categories', 'labels', 'decisions']) {
    data.stores[name] = await getAll(name);
  }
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
  for (const name of ['accounts', 'transactions', 'rules', 'categories', 'labels', 'decisions']) {
    await clear(name);
    await putMany(name, data.stores[name] || []);
  }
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

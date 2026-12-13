/**
 * app.js — Interfaz movil-first (PWA).
 *
 * Vistas en pestañas inferiores: Panel, Importar, Pendientes, Traspasos, Más.
 * Todos los datos viven en IndexedDB del telefono (ver store.js); la copia de
 * seguridad se exporta/importa como fichero JSON.
 */

'use strict';

import * as core from './core.js';
import { readSheetRows } from './xlsx.js';
import * as store from './store.js';
import { barLineChart, donutChart, lineChart } from './charts.js';

const $ = (sel) => document.querySelector(sel);
const h = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'html') node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const child of [].concat(children)) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
};

let VIEW = 'panel';

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', async () => {
  await store.ensureSeedData();
  buildNav();
  await render();
  setupUpdateBanner();
  await maybeBackupReminder();
  await store.requestPersistentStorage();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
});

// --- Aviso de version nueva del service worker --------------------------------

let updating = false;

function setupUpdateBanner() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (updating) location.reload();
  });
  navigator.serviceWorker.ready.then((registration) => {
    if (registration.waiting) showUpdateBanner(registration);
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          showUpdateBanner(registration);
        }
      });
    });
    // Las PWAs instaladas pueden reanudarse desde memoria sin re-descargar
    // nada, y entonces nunca llegarian a comprobar si hay version nueva.
    // Comprueba al reabrir la app y cada 30 minutos.
    const checkForUpdate = () => registration.update().catch(() => {});
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkForUpdate();
    });
    setInterval(checkForUpdate, 30 * 60 * 1000);
  });
}

function showUpdateBanner(registration) {
  if (document.querySelector('.update-banner')) return;
  const banner = h('div', { class: 'update-banner' }, [
    h('span', {}, 'Hay una versión nueva, recargar'),
    h('button', {
      class: 'btn small',
      onclick: () => {
        updating = true;
        registration.waiting?.postMessage({ action: 'SKIP_WAITING' });
      },
    }, 'Recargar'),
  ]);
  document.body.prepend(banner);
}

// --- Recordatorio de copia de seguridad (> 30 dias) ---------------------------

async function maybeBackupReminder() {
  try {
    const days = await store.daysSinceLastBackup();
    const hasData = (await store.listTransactions()).length > 0;
    if (hasData && (days == null || days > 30)) {
      const banner = h('div', { class: 'backup-banner' }, [
        h('span', {}, days == null
          ? 'Tus datos solo viven en este teléfono: todavía no has exportado ninguna copia.'
          : `Hacen ${days} días desde tu última copia de seguridad.`),
        h('button', { class: 'btn small', onclick: () => { VIEW = 'mas'; buildNav(); render(); } },
          'Exportar copia'),
      ]);
      document.body.prepend(banner);
    }
  } catch { /* no bloquea el arranque */ }
}

const TABS = [
  ['panel', '📊', 'Panel'],
  ['importar', '📥', 'Importar'],
  ['pendientes', '🏷️', 'Pendientes'],
  ['traspasos', '🔁', 'Traspasos'],
  ['mas', '⚙️', 'Más'],
];

function buildNav() {
  const nav = $('#nav');
  nav.innerHTML = '';
  for (const [id, icon, label] of TABS) {
    nav.appendChild(h('button', {
      class: 'tab' + (VIEW === id ? ' active' : ''),
      'data-view': id,
      onclick: () => { VIEW = id; buildNav(); render(); },
    }, [h('span', { class: 'tab-icon' }, icon), h('span', { class: 'tab-label' }, label)]));
  }
}

async function render() {
  const main = $('#main');
  main.innerHTML = '';
  try {
    if (VIEW === 'panel') await renderPanel(main);
    else if (VIEW === 'importar') await renderImport(main);
    else if (VIEW === 'pendientes') await renderPendientes(main);
    else if (VIEW === 'traspasos') await renderTraspasos(main);
    else await renderMas(main);
  } catch (err) {
    main.appendChild(h('div', { class: 'error' }, 'Error: ' + err.message));
  }
}

function title(main, text, subtitle = '') {
  main.appendChild(h('h1', {}, text));
  if (subtitle) main.appendChild(h('p', { class: 'subtitle' }, subtitle));
}

function card(cls = '', ...children) {
  return h('div', { class: 'card ' + cls }, children);
}

function toast(msg, ok = true) {
  const node = h('div', { class: 'toast ' + (ok ? 'ok' : 'err') }, msg);
  document.body.appendChild(node);
  setTimeout(() => node.remove(), 4000);
}

// ---------------------------------------------------------------------------
// Vista: Panel
// ---------------------------------------------------------------------------

async function renderPanel(main) {
  const accounts = await store.listAccounts();
  const allTxs = await store.listTransactions();
  const categories = await store.getAll('categories');
  const kinds = core.categoryKinds(categories);
  title(main, '📊 Panel', 'Hogar · propietarios · Común — siempre sin traspasos internos');

  if (!allTxs.length) {
    main.appendChild(card('', h('p', {}, 'Todavía no hay movimientos. Importa un extracto en la pestaña 📥 Importar.')));
    return;
  }

  // Selector de vista y mes. Los propietarios salen de la configuracion
  // (campo propietario de las cuentas), nunca del codigo.
  let view = 'Hogar';
  const owners = [...new Set(accounts.map((a) => a.owner).filter(Boolean))];
  const viewSel = h('select', { class: 'select', onchange: (e) => { view = e.target.value; paint(); } },
    ['Hogar', ...owners, 'Común'].map((v) => h('option', { value: v }, v)));
  const monthSel = h('select', { class: 'select', onchange: (e) => { paint(); } });
  const rangeSel = h('select', { class: 'select', onchange: () => { paint(); } },
    [
      ['mes', 'Mes seleccionado'], ['3', 'Últimos 3 meses'], ['6', 'Últimos 6 meses'],
      ['12', 'Últimos 12 meses'], ['todo', 'Todo el histórico'],
    ].map(([v, label]) => h('option', { value: v }, label)));
  const accountsForView = (v) => v === 'Hogar' ? accounts
    : v === 'Común' ? accounts.filter((a) => a.type === 'comun')
    : accounts.filter((a) => a.owner === v);
  const container = h('div', {});

  // Estado de la tarjeta de evolucion (persiste al repintar el Panel).
  const evoState = { mode: 'categoria', category: '', commerce: '', range: '12' };

  main.appendChild(h('div', { class: 'row' }, [viewSel, monthSel, rangeSel]));
  main.appendChild(h('p', { class: 'hint' },
    'Los KPIs describen SOLO el mes elegido en el desplegable de la derecha. El donut de categorías admite un rango (último selector); la gráfica de barras y la de saldo muestran todos los meses.'));
  main.appendChild(container);

  async function paint() {
    container.innerHTML = '';
    const viewAccounts = accountsForView(view);
    const viewIds = new Set(viewAccounts.map((a) => a.id));
    const viewTxs = allTxs.filter((t) => viewIds.has(t.accountId));
    const months = [...new Set(viewTxs.map((t) => t.date.slice(0, 7)))].sort();
    if (!months.length) {
      container.appendChild(card('', h('p', {}, 'Sin movimientos en esta vista.')));
      return;
    }
    const currentSel = monthSel.value;
    monthSel.innerHTML = '';
    for (const m of months) monthSel.appendChild(h('option', { value: m }, m));
    if (currentSel && months.includes(currentSel)) monthSel.value = currentSel;
    const month = monthSel.value || months[months.length - 1];

    const kpis = core.monthKPIs(viewTxs, viewAccounts, month, categories);
    container.appendChild(kpiGrid(kpis));

    container.appendChild(card('', h('p', { class: 'hint' },
      `🔁 Traspasos del mes: ${core.fmtEur(kpis.traspasosMes)} (excluidos de ingresos y gastos)`)));
    for (const w of kpis.avisos) container.appendChild(h('div', { class: 'warn' }, w));

    const flows = core.effectiveFlows(viewTxs, viewAccounts);

    // Grafico 1: ingresos vs gastos vs ahorro.
    const g1 = card('', h('h2', {}, 'Ingresos vs gastos vs ahorro'));
    const g1div = h('div', {});
    g1.appendChild(g1div);
    container.appendChild(g1);
    const series = core.monthlySeries(flows, kinds);
    barLineChart(g1div,
      series.map((s) => s.month),
      [
        { name: 'Ingresos', values: series.map((s) => s.Ingresos), color: '#2e7d32' },
        { name: 'Gastos', values: series.map((s) => s.Gastos), color: '#c62828' },
        { name: 'Ahorro', values: series.map((s) => s.Ahorro), type: 'line', color: '#1565c0' },
      ]);

    // Grafico 2: donut de categorias con rango configurable (por defecto, el
    // mes seleccionado; presets terminando en ese mes; o todo el historico).
    const range = rangeSel.value || 'mes';
    let rangeMonths, rangeLabel;
    if (range === 'todo') {
      rangeMonths = months;
      rangeLabel = 'Todo el histórico';
    } else if (range === 'mes') {
      rangeMonths = [month];
      rangeLabel = month;
    } else {
      const n = Number(range);
      const idx = months.indexOf(month);
      rangeMonths = months.slice(Math.max(0, idx - (n - 1)), idx + 1);
      rangeLabel = rangeMonths.length > 1
        ? `${rangeMonths[0]} \u2192 ${month} (${rangeMonths.length} meses)`
        : month;
    }
    const g2 = card('', h('h2', {}, `Gasto por categoría — ${rangeLabel}`));
    const g2div = h('div', {});
    g2.appendChild(g2div);
    container.appendChild(g2);
    const donut = core.expensesByCategoryRange(flows, rangeMonths, kinds);
    donutChart(g2div,
      donut.map((d) => d.category + (d.subcategory ? ` / ${d.subcategory}` : '')),
      donut.map((d) => d.gasto));
    const totalRango = donut.reduce((s, d) => s + d.gasto, 0);
    g2.appendChild(h('p', { class: 'hint' },
      donut.length
        ? `Total del rango: ${core.fmtEur(totalRango)} \u00b7 media mensual: ` +
          `${core.fmtEur(totalRango / rangeMonths.length)} (${rangeMonths.length} ${rangeMonths.length === 1 ? 'mes' : 'meses'})`
        : 'Sin gastos en el rango.'));

    // Grafico 2b: evolucion de una categoria o de un comercio + top comercios.
    const gastoCats = categories.filter((c) => ['fijo', 'variable'].includes(c.kind));
    const evoCard = card('', h('h2', {}, 'Evolución de gasto'),
      h('p', { class: 'hint' },
        'Elige una categoría o busca un comercio (p. ej. AMAZON encaja con AMAZON MKTPLACE y con WWW AMAZON). El rango termina en el último mes con datos de esta vista.'));
    const evoMode = h('select', { class: 'select' }, [
      h('option', { value: 'categoria' }, 'Categoría'),
      h('option', { value: 'comercio' }, 'Comercio'),
    ]);
    evoMode.value = evoState.mode;
    const evoCat = h('select', { class: 'select' },
      gastoCats.map((c) => h('option', { value: c.name }, c.name)));
    if (!evoState.category && gastoCats.length) evoState.category = gastoCats[0].name;
    evoCat.value = evoState.category;
    const evoCom = h('input', { class: 'input', type: 'search',
      placeholder: 'Comercio (p. ej. AMAZON)', value: evoState.commerce });
    const evoRange = h('select', { class: 'select' }, [
      h('option', { value: '6' }, 'Últimos 6 meses'),
      h('option', { value: '12' }, 'Últimos 12 meses'),
      h('option', { value: 'todo' }, 'Todo el histórico'),
    ]);
    evoRange.value = evoState.range;
    const evoBody = h('div', {});
    const syncEvoControls = () => {
      evoCat.style.display = evoState.mode === 'categoria' ? '' : 'none';
      evoCom.style.display = evoState.mode === 'comercio' ? '' : 'none';
    };
    evoMode.addEventListener('change', () => { evoState.mode = evoMode.value; syncEvoControls(); renderEvo(); });
    evoCat.addEventListener('change', () => { evoState.category = evoCat.value; renderEvo(); });
    evoCom.addEventListener('change', () => { evoState.commerce = evoCom.value; renderEvo(); });
    evoRange.addEventListener('change', () => { evoState.range = evoRange.value; renderEvo(); });
    syncEvoControls();

    function renderEvo() {
      evoBody.innerHTML = '';
      const rms = evoState.range === 'todo'
        ? months
        : months.slice(Math.max(0, months.length - Number(evoState.range)));
      if (!rms.length) { evoBody.appendChild(h('p', {}, 'Sin meses con datos.')); return; }
      let filterTx, titulo, vacio;
      if (evoState.mode === 'categoria') {
        if (!evoState.category) { evoBody.appendChild(h('p', {}, 'Elige una categoría.')); return; }
        filterTx = (t) => t.category === evoState.category;
        titulo = `Gasto en ${evoState.category}`;
        vacio = 'Sin gastos de esta categoría en el rango.';
      } else {
        const q = core.normalizeMerchant(evoState.commerce);
        if (!q) { evoBody.appendChild(h('p', {}, 'Escribe un comercio.')); return; }
        filterTx = (t) => core.merchantLabelMatches(core.merchantLabel(t), q);
        titulo = `Gasto en "${evoState.commerce.trim().toUpperCase()}"`;
        vacio = 'Sin movimientos de ese comercio en el rango (prueba con menos letras).';
      }
      evoBody.appendChild(h('h3', {}, titulo));
      const serie = core.monthlyGastoSeries(flows, rms, kinds, filterTx);
      const total = serie.reduce((s, p) => s + p.gasto, 0);
      const media = total / rms.length;
      if (total > 0) {
        barLineChart(evoBody, serie.map((p) => p.month), [
          { name: 'Gasto', values: serie.map((p) => p.gasto), type: 'line', color: '#c62828' },
          { name: 'Media', values: serie.map(() => Math.round(media * 100) / 100), type: 'line', color: '#1565c0' },
        ]);
        evoBody.appendChild(h('p', { class: 'hint' },
          `Total: ${core.fmtEur(total)} \u00b7 media mensual: ${core.fmtEur(media)}`));
      } else {
        evoBody.appendChild(h('p', {}, vacio));
      }
      const top = core.topMerchants(flows, rms, kinds, filterTx, 10);
      if (top.length) {
        evoBody.appendChild(h('h3', {}, 'Top comercios en el rango'));
        for (const g of top) {
          evoBody.appendChild(h('div', { class: 'tx-row' }, [
            h('div', { class: 'tx-main' }, [
              h('span', { class: 'tx-concept' }, g.name),
              h('span', { class: 'tx-sub' },
                `${g.count} movimiento${g.count === 1 ? '' : 's'}` +
                `${g.categories.length ? ' \u00b7 ' + g.categories.join(', ') : ''}`),
            ]),
            h('span', { class: 'tx-amount neg' }, core.fmtEur(g.total)),
          ]));
        }
      }
    }
    renderEvo();
    evoCard.appendChild(h('div', { class: 'form' }, [evoMode, evoCat, evoCom, evoRange]));
    evoCard.appendChild(evoBody);
    container.appendChild(evoCard);

    // Grafico 3: evolucion del saldo (los puntos van como {x: fecha, y: saldo}).
    const g3 = card('', h('h2', {}, 'Evolución del saldo'));
    const g3div = h('div', {});
    g3.appendChild(g3div);
    container.appendChild(g3);
    lineChart(g3div, [{
      name: 'Total',
      points: core.balanceEvolutionTotal(viewTxs, viewAccounts)
        .map((p) => ({ x: p.date, y: p.saldo })),
    }]);

    // Ultimos movimientos.
    const list = card('', h('h2', {}, 'Últimos movimientos'));
    for (const tx of viewTxs.slice(-15).reverse()) {
      const account = accounts.find((a) => a.id === tx.accountId);
      list.appendChild(h('div', { class: 'tx-row' }, [
        h('div', { class: 'tx-main' }, [
          h('span', { class: 'tx-concept' }, tx.concept || tx.detail || '(sin detalle)'),
          h('span', { class: 'tx-sub' }, `${core.fmtDateEs(tx.date)} · ${account ? account.name : ''} · ${tx.category || 'sin categoría'}`),
        ]),
        h('span', { class: 'tx-amount ' + (tx.amount >= 0 ? 'pos' : 'neg') }, core.signEur(tx.amount) + ' €'),
      ]));
    }
    container.appendChild(list);
  }
  await paint();
}

function kpiGrid(k) {
  const delta = (cur, prev, unit = ' €', dec = 2) => {
    if (!prev) return '';
    const d = cur - prev;
    const cls = d >= 0 ? 'pos' : 'neg';
    return `<span class="delta ${cls}">${d >= 0 ? '▲' : '▼'} ${d.toFixed(dec)}${unit}</span>`;
  };
  const deltaPP = (cur, prev) => {
    const d = (cur - prev) * 100;
    return `<span class="delta ${d >= 0 ? 'pos' : 'neg'}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1)} pp</span>`;
  };
  return h('div', { class: 'kpi-grid' }, [
    kpi('Ingresos', core.fmtEur(k.ingresos), delta(k.ingresos, k.prevIngresos)),
    kpi('Gastos', core.fmtEur(k.gastos), delta(k.gastos, k.prevGastos)),
    kpi('Ahorro neto', core.fmtEur(k.ahorro), delta(k.ahorro, k.prevAhorro)),
    kpi('Tasa de ahorro', (k.tasaAhorro * 100).toFixed(1) + ' %', deltaPP(k.tasaAhorro, k.prevTasaAhorro)),
    kpi('Liquidez', core.fmtEur(k.liquidez), delta(k.liquidez, k.prevLiquidez)),
    kpi('Meses de colchón', k.mesesColchon.toFixed(1), delta(k.mesesColchon, k.prevMesesColchon, '', 1)),
  ]);
}

function kpi(label, value, deltaHtml) {
  return h('div', { class: 'kpi' }, [
    h('span', { class: 'kpi-label' }, label),
    h('span', { class: 'kpi-value' }, value),
    deltaHtml ? h('span', { html: deltaHtml }) : null,
  ]);
}

// ---------------------------------------------------------------------------
// Vista: Importar
// ---------------------------------------------------------------------------

async function renderImport(main) {
  title(main, '📥 Importar extractos',
    'BBVA: Excel hoja "Informe BBVA". CaixaBank: CSV ";". Del más reciente al más antiguo: se ordenan al importar.');

  const input = h('input', { type: 'file', accept: '.xlsx,.xls,.csv,.txt', class: 'file-input' });
  const area = h('div', {});
  main.appendChild(card('', input, area));

  // Ultimas importaciones (lotes): cada una se puede deshacer entera.
  const batches = (await store.getAll('batches')).sort((a, b) => b.id - a.id).slice(0, 5);
  if (batches.length) {
    const accountsAll = await store.listAccounts();
    const bCard = card('', h('h2', {}, 'Últimas importaciones'),
      h('p', { class: 'hint' }, 'Deshacer elimina los movimientos del lote y los emparejamientos que creó.'));
    for (const b of batches) {
      const acc = accountsAll.find((a) => a.id === b.accountId);
      const undoBtn = h('button', { class: 'btn small ghost' }, '\u21a9 Deshacer');
      undoBtn.addEventListener('click', async () => {
        if (!confirm(`\u00bfDeshacer la importaci\u00f3n de '${b.fileName}' (${b.count} movimientos)?`)) return;
        const n = await store.undoBatch(b.id);
        toast(`Importaci\u00f3n deshecha: ${n} movimientos eliminados`);
        render();
      });
      bCard.appendChild(h('div', { class: 'tx-row' }, [
        h('div', { class: 'tx-main' }, [
          h('span', { class: 'tx-concept' }, `${acc ? acc.name : 'cuenta ' + b.accountId} \u2014 ${b.fileName}`),
          h('span', { class: 'tx-sub' },
            `${b.count} movimientos \u00b7 ${new Date(b.importedAt).toLocaleString('es-ES')}`),
        ]),
        undoBtn,
      ]));
    }
    main.appendChild(bCard);
  }
  input.addEventListener('change', () => {
    if (input.files[0]) {
      handleFile(input.files[0], area).catch((err) => {
        area.innerHTML = '';
        area.appendChild(h('div', { class: 'error' },
          `No se pudo leer el fichero: ${err.message}`));
      });
      input.value = '';
    }
  });
}

// Texto con la codificacion correcta: UTF-8; si hay caracteres rotos
// (CaixaBank a veces exporta en ISO-8859-1), se reintenta en latin-1.
function decodeTextSmart(bytes) {
  const utf8 = new TextDecoder('utf-8').decode(bytes);
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('iso-8859-1').decode(bytes); } catch { return utf8; }
}

async function handleFile(file, area) {
  area.innerHTML = '';
  area.appendChild(h('p', { class: 'hint' },
    `Leyendo ${file.name} (${(file.size / 1024).toFixed(1)} KB)…`));
  try {
    let parsed;
    // Tipo por contenido, no por extension: XLSX empieza por 'PK' (zip);
    // todo lo demas se prueba como CSV de CaixaBank.
    const bytes = new Uint8Array(await file.arrayBuffer());
    const isXlsx = bytes.length > 1 && bytes[0] === 0x50 && bytes[1] === 0x4B;
    if (isXlsx) {
      const rows = await readSheetRows(bytes.buffer, 'Informe BBVA');
      parsed = core.isBBVACardRows(rows)
        ? core.parseBBVACard(rows)
        : core.parseBBVARows(rows);
    } else {
      parsed = core.parseCaixaBank(decodeTextSmart(bytes));
    }
    const { txs, meta, warnings } = parsed;
    area.innerHTML = '';

    // Metadatos.
    const metaCard = card('', h('h2', {}, 'Fichero reconocido'));
    metaCard.appendChild(h('p', {},
      `${meta.filasLeidas} movimientos · ${core.fmtDateEs(meta.rango[0])} → ${core.fmtDateEs(meta.rango[1])}`));
    if (meta.iban) metaCard.appendChild(h('p', {}, `IBAN: ${meta.iban}`));
    if (meta.titulares && meta.titulares.length) {
      metaCard.appendChild(h('p', {}, `Titulares: ${meta.titulares.join(', ')}`));
    }
    if (meta.saldoDisponible != null) {
      metaCard.appendChild(h('p', {}, `Saldo disponible (cabecera): ${core.fmtEur(meta.saldoDisponible)}`));
    }
    area.appendChild(metaCard);

    // Cuenta de destino: siempre asignable en la subida, con sugerencia
    // automatica (IBAN exacto; tarjeta BBVA para su extracto; si no, la
    // unica cuenta del mismo banco). Muestra la fecha del ultimo movimiento
    // de cada cuenta para ver cuales estan desactualizadas.
    const fileFormat = meta.banco === 'BBVA Tarjeta' ? 'bbva-tarjeta'
      : meta.banco === 'BBVA' ? 'bbva-excel' : 'caixa-csv';
    const accounts = (await store.listAccounts()).filter((a) =>
      a.format === fileFormat || !a.format);
    const normIban = (s) => (s || '').replace(/\s+/g, '').toUpperCase();
    const lastDate = new Map();
    for (const t of await store.listTransactions()) {
      const cur = lastDate.get(t.accountId);
      if (!cur || t.date > cur) lastDate.set(t.accountId, t.date);
    }
    let suggested = null;
    if (meta.iban) suggested = accounts.find((a) => normIban(a.iban) === meta.iban) || null;
    else if (meta.banco === 'BBVA Tarjeta') {
      suggested = accounts.find((a) => a.isCardAccount) || null;
    }
    if (!suggested && meta.banco !== 'BBVA Tarjeta') {
      const sameBank = accounts.filter((a) => a.bank === meta.banco && !a.isCardAccount);
      if (sameBank.length === 1) suggested = sameBank[0];
    }

    const accountCard = card('', h('h2', {}, 'Cuenta de destino'),
      h('p', { class: 'hint' },
        `Solo se listan cuentas con formato compatible (${fileFormat}); asigna el fichero o crea la cuenta (se le pondra este formato).`));
    const accSel = h('select', { class: 'select' }, [
      h('option', { value: '__new__' }, '\u2795 Crear cuenta nueva\u2026'),
      ...accounts.map((a) => h('option', { value: String(a.id) },
        `${a.name} (${a.bank}${a.iban ? ' \u00b7 ****' + a.iban.slice(-4) : ''}` +
        `${lastDate.has(a.id) ? ' \u00b7 \u00falt. ' + core.fmtDateEs(lastDate.get(a.id)) : ' \u00b7 sin movimientos'})`)),
    ]);
    if (suggested) accSel.value = String(suggested.id);
    const isCaixa = meta.banco === 'CaixaBank';
    const nameIn = h('input', { class: 'input', placeholder: 'Nombre de la cuenta',
      value: isCaixa ? 'CaixaBank nueva' : 'BBVA personal' });
    const typeSel = h('select', { class: 'select' },
      ['personal', 'comun', 'ahorro'].map((t) =>
        h('option', { value: t, selected: isCaixa && meta.titulares.length > 1 && t === 'comun' },
          t === 'común' ? 'común' : t)));
    const holdersIn = h('input', { class: 'input', placeholder: 'Titular(es)',
      value: (meta.titulares || []).join(', ') });
    const newFields = h('div', { class: 'form' }, [nameIn, typeSel, holdersIn]);
    const toggleNew = () => {
      newFields.style.display = accSel.value === '__new__' ? '' : 'none';
    };
    accSel.addEventListener('change', toggleNew);
    toggleNew();
    const goBtn = h('button', { class: 'btn primary' }, 'Continuar \u2192');
    goBtn.addEventListener('click', async () => {
      let account;
      if (accSel.value === '__new__') {
        if (!nameIn.value.trim()) { toast('El nombre es obligatorio', false); return; }
        // Saldo inicial que necesita la cuenta para cuadrar con el extracto:
        // saldo del primer movimiento con saldo menos su importe.
        const first = txs.find((t) => t.balance != null);
        const initial = first ? Math.round((first.balance - first.amount) * 100) / 100 : 0;
        account = await store.createAccount({
          name: nameIn.value.trim(), bank: meta.banco,
          iban: meta.iban || null, type: typeSel.value,
          holders: holdersIn.value.trim(),
          initialBalance: initial,
        });
        toast(`Cuenta '${account.name}' creada` +
          (first ? ` con saldo inicial ${core.fmtEur(initial)}` : ''));
      } else {
        account = accounts.find((a) => String(a.id) === accSel.value);
        if (account && !account.iban && meta.iban) {
          await store.put('accounts', { ...account, iban: meta.iban });
          toast(`IBAN guardado en '${account.name}' para futuras cargas`);
        }
      }
      await reviewAndSave(account, txs, meta, warnings, area, file.name);
    });
    accountCard.appendChild(accSel);
    accountCard.appendChild(newFields);
    accountCard.appendChild(goBtn);
    area.appendChild(accountCard);
  } catch (err) {
    area.innerHTML = '';
    area.appendChild(h('div', { class: 'error' }, 'No se pudo importar: ' + err.message));
  }
}

async function reviewAndSave(account, txs, meta, warnings, area, sourceName) {
  area.innerHTML = '';

  // Validacion de cadena de saldos.
  const chain = core.validateBalanceChain(txs, meta.saldoDisponible ?? null);
  if (!chain.length) {
    area.appendChild(h('div', { class: 'ok' }, '✅ Cadena de saldos verificada sin saltos.'));
  } else {
    area.appendChild(h('div', { class: 'warn' }, '⚠️ Validación de saldos:'));
    for (const w of chain) area.appendChild(h('div', { class: 'warn small' }, w));
  }
  for (const w of warnings) area.appendChild(h('div', { class: 'hint' }, '· ' + w));

  // Auto-categorizacion con el motor de reglas. BBVA cuenta busca en
  // Concepto+Movimiento; CaixaBank y tarjeta solo en Concepto.
  const searchMode = meta.banco === 'BBVA' ? 'all' : 'concepto';
  core.categorizePending(txs, await store.getAll('rules'), searchMode);
  if (meta.banco === 'CaixaBank') core.postprocessCaixaReturns(txs);

  // Sugerencia por categoria BBVA de la tarjeta (solo si la regla no aplico).
  if (meta.banco === 'BBVA Tarjeta') {
    const cardMap = {
      ...core.CARD_CATEGORY_MAP_DEFAULTS,
      ...((await store.getMeta('cardCategoryMap')) || {}),
    };
    const categories = await store.getAll('categories');
    for (const tx of txs) {
      if (tx.categoria_banco && tx.category == null) {
        tx.category = core.resolveBankCategory(tx.categoria_banco, cardMap, categories);
      }
    }
  }

  // Validacion sin saldo (tarjeta): parejas de recibos probadas en memoria
  // con lo ya guardado; avisos de pagos/recibos sin pareja.
  const merged = [
    ...(await store.listTransactions()).map((t) => ({ ...t })),
    ...txs.map((t) => ({ ...t })),
  ];
  for (const [charge, receipt] of core.matchCardReceipts(merged)) {
    charge.isPaired = true; receipt.isPaired = true;
  }
  for (const w of core.cardReceiptPairingWarnings(merged)) {
    area.appendChild(h('div', { class: 'warn small' }, w));
  }

  // Resumen antes de guardar: cuenta, rango, nuevos y duplicados que se
  // omitiran, y saldo final (o recibos de tarjeta, que no traen saldo).
  core.assignFingerprints(account.id, txs);
  const existingFps = new Set(
    (await store.listTransactionsOfAccount(account.id)).map((t) => t.fingerprint));
  const nuevos = txs.filter((t) => !existingFps.has(t.fingerprint)).length;
  const summaryCard = card('', h('h2', {}, 'Resumen de la importación'));
  summaryCard.appendChild(h('p', {},
    `Cuenta: ${account.name} · ${meta.filasLeidas} movimientos · ` +
    `${core.fmtDateEs(meta.rango[0])} \u2192 ${core.fmtDateEs(meta.rango[1])}`));
  summaryCard.appendChild(h('p', {},
    `Nuevos: ${nuevos} \u00b7 Duplicados que se omitir\u00e1n: ${txs.length - nuevos}`));
  if (meta.banco === 'BBVA Tarjeta') {
    const reciboTx = (t) => core.normalizeText(t.concept) === core.CARD_RECEIPT_CONCEPT;
    const recibos = merged.slice(merged.length - txs.length).filter(reciboTx);
    const emparejados = recibos.filter((t) => t.isPaired).length;
    summaryCard.appendChild(h('p', {},
      `Tarjeta (este formato no trae saldo): ${emparejados} pagos emparejados \u00b7 ` +
      `${recibos.length - emparejados} sin emparejar`));
  } else {
    const conSaldo = txs.filter((t) => t.balance != null);
    const lastBal = conSaldo.length ? conSaldo.reduce((a, b) => (a.date >= b.date ? a : b)) : null;
    summaryCard.appendChild(h('p', {}, lastBal
      ? `Saldo final seg\u00fan extracto: ${core.fmtEur(lastBal.balance)}`
      : 'Este extracto no trae saldo.'));
    // Saldo inicial que necesita la cuenta para que todo cuadre, con ajuste
    // a un toque si el guardado no coincide. La grafica de evolucion se ancla
    // en los saldos del extracto, asi que este valor solo afecta a los meses
    // anteriores al primer extracto importado.
    const first = conSaldo.length ? conSaldo[0] : null; // txs van en orden cronologico
    if (first) {
      const needed = Math.round((first.balance - first.amount) * 100) / 100;
      const diff = Math.abs((account.initialBalance || 0) - needed);
      summaryCard.appendChild(h('p', {},
        `Saldo inicial necesario para cuadrar: ${core.fmtEur(needed)}` +
        (diff <= 0.02
          ? ' \u2713 (ya configurado)'
          : ` \u2014 la cuenta tiene ${core.fmtEur(account.initialBalance || 0)}`)));
      if (diff > 0.02) {
        const fixBtn = h('button', { class: 'btn small' },
          `Ajustar saldo inicial de '${account.name}' a ${core.fmtEur(needed)}`);
        fixBtn.addEventListener('click', async () => {
          await store.put('accounts', { ...account, initialBalance: needed });
          account.initialBalance = needed;
          fixBtn.disabled = true;
          fixBtn.textContent = '\u2705 Saldo inicial ajustado';
          toast('Saldo inicial actualizado: el saldo cuadrar\u00e1 con el extracto');
        });
        summaryCard.appendChild(fixBtn);
      }
    }
  }
  area.appendChild(summaryCard);

  // Revision compacta para movil: cada fila con toggle de inclusion y
  // categoria (solo si no la asigno una regla).
  const reviewCard = card('', h('h2', {}, 'Revisión antes de guardar'),
    h('p', { class: 'hint' }, 'Desmarca lo que no quieras guardar. Los importes se pueden corregir luego en Pendientes.'));
  const rows = txs.map((tx) => ({ tx, include: true }));
  for (const row of rows) {
    const checkbox = h('input', { type: 'checkbox', checked: '', class: 'chk' });
    checkbox.addEventListener('change', () => { row.include = checkbox.checked; });
    reviewCard.appendChild(h('div', { class: 'tx-row' }, [
      checkbox,
      h('div', { class: 'tx-main' }, [
        h('span', { class: 'tx-concept' }, row.tx.concept || '(sin detalle)'),
        h('span', { class: 'tx-sub' },
          `${core.fmtDateEs(row.tx.date)} · ${row.tx.category || 'sin categoría'}` +
          `${row.tx.categoria_banco ? ' · BBVA: ' + row.tx.categoria_banco : ''}` +
          `${row.tx.isInternal ? ' · traspaso interno' : ''}`),
      ]),
      h('span', { class: 'tx-amount ' + (row.tx.amount >= 0 ? 'pos' : 'neg') }, core.signEur(row.tx.amount) + ' €'),
    ]));
  }
  area.appendChild(reviewCard);

  const saveBtn = h('button', { class: 'btn primary' }, '💾 Confirmar y guardar');
  saveBtn.addEventListener('click', async () => {
    const toSave = rows.filter((r) => r.include).map((r) => ({ ...r.tx }));
    if (!toSave.length) { toast('No hay movimientos marcados', false); return; }
    const { inserted, skipped } = await store.saveTransactions(
      account.id, toSave, sourceName || 'import');
    // Si la cuenta tenia saldo inicial 0 y el extracto trae saldos, se ajusta
    // solo para que la evolucion del saldo cuadre con el extracto.
    const firstBal = toSave.find((t) => t.balance != null);
    if (firstBal && !(account.initialBalance)) {
      const needed = Math.round((firstBal.balance - firstBal.amount) * 100) / 100;
      await store.put('accounts', { ...account, initialBalance: needed });
      toast(`Saldo inicial de '${account.name}' ajustado a ${core.fmtEur(needed)} para cuadrar`);
    }
    await runPostImport();
    saveBtn.disabled = true;
    toast(`Guardados ${inserted} movimientos`);
    if (meta.banco === 'BBVA Tarjeta') {
      await showCardSuggestions(area);
      return;
    }
    VIEW = 'panel'; buildNav(); render();
  });
  area.appendChild(h('div', { class: 'btn-row' }, [saveBtn]));
}

// Post-importacion: etiquetas + parejas claras automaticas + recibos tarjeta.
async function runPostImport() {
  let txs = await store.listTransactions();
  const changed = core.detectLabelBased(txs, await store.getAll('labels'));
  for (const txObj of changed) await store.updateTransaction(txObj.id, { isInternal: txObj.isInternal });
  txs = await store.listTransactions();
  const { clear } = core.findPairCandidates(txs, await store.getAll('decisions'));
  for (const [out, inn] of clear) {
    await store.updateTransaction(out.id, { isPaired: true });
    await store.updateTransaction(inn.id, { isPaired: true });
    await store.put('decisions', { id: `${out.id}|${inn.id}`, txOutId: out.id, txInId: inn.id, decision: 'pair' });
  }
  // Tarjeta BBVA: pago 'RECIBO MES ANTERIOR' <-> cargo 'Recibo tarjeta credito'.
  txs = await store.listTransactions();
  for (const [charge, receipt] of core.matchCardReceipts(txs)) {
    await store.updateTransaction(charge.id, { isPaired: true });
    await store.updateTransaction(receipt.id, { isPaired: true });
    await store.put('decisions', {
      id: `${charge.id}|${receipt.id}`, txOutId: charge.id, txInId: receipt.id, decision: 'pair',
    });
  }
  // Pagos de tarjeta sin pareja (extracto BBVA no al dia): traspaso interno.
  txs = await store.listTransactions();
  for (const r of txs.filter((t) => t.amount > 0 && !t.isPaired && !t.isInternal &&
      core.normalizeText(t.concept).includes(core.CARD_RECEIPT_CONCEPT))) {
    await store.updateTransaction(r.id, { isInternal: true });
  }
}

// ---------------------------------------------------------------------------
// Reglas aprendidas desde la tarjeta BBVA
// ---------------------------------------------------------------------------

/** Modo de busqueda de reglas para una cuenta: CaixaBank y tarjeta solo
 * Concepto; BBVA cuenta Concepto+Movimiento. */
function searchModeForAccount(account) {
  if (!account) return 'all';
  return (account.isCardAccount || account.format === 'bbva-tarjeta' ||
    account.format === 'caixa-csv' || account.bank === 'CaixaBank')
    ? 'concepto' : 'all';
}

/** Guarda una regla aprendida (origen 'tarjeta', prioridad 60: por debajo de
 * las manuales del usuario y por encima de las genericas) y la aplica a lo ya
 * guardado: pendientes de todas las cuentas y movimientos de tarjeta con
 * categoria del banco. */
async function acceptCardRule(row) {
  if (!row.category) return;
  const rules = await store.getAll('rules');
  if (rules.some((r) => core.normalizeText(r.keyword) === row.name && r.origin === 'tarjeta')) return;
  await store.put('rules', {
    id: rules.reduce((m, r) => Math.max(m, r.id), 0) + 1,
    keyword: row.name, field: 'all', category: row.category,
    kind: 'variable', isFixed: 0, priority: 60, origin: 'tarjeta',
  });
  const updated = await store.getAll('rules');
  const accounts = await store.listAccounts();
  const modeByAccount = new Map(accounts.map((a) => [a.id, searchModeForAccount(a)]));
  for (const t of await store.listTransactions()) {
    if (t.category != null && !t.categoria_banco) continue;
    const match = core.applyRules(t.concept, t.detail, updated, modeByAccount.get(t.accountId) || 'all');
    if (match && (t.category == null || match.origin === 'tarjeta') &&
        t.category !== match.category) {
      await store.updateTransaction(t.id, {
        category: match.category, subcategory: match.subcategory || null,
        isFixed: match.isFixed ?? null,
      });
    }
  }
}

/** Pantalla 'Reglas sugeridas desde la tarjeta': comercios agrupados,
 * ordenados por importe, con categoria propuesta editable. */
async function showCardSuggestions(area) {
  area.innerHTML = '';
  const cardTxs = (await store.listTransactions()).filter((t) => t.categoria_banco);
  const suggestions = core.cardMerchantSuggestions(cardTxs);
  const categories = (await store.getAll('categories'))
    .filter((c) => ['fijo', 'variable'].includes(c.kind));
  const sugCard = card('', h('h2', {}, 'Reglas sugeridas desde la tarjeta'),
    h('p', { class: 'hint' },
      'Un comercio aceptado crea una regla (origen tarjeta) que se aplica a todas las cuentas, presentes y futuras. Las reglas manuales tienen prioridad sobre estas.'));
  if (!suggestions.length) {
    sugCard.appendChild(h('p', {}, 'Sin comercios con nombre suficiente para sugerir reglas.'));
    const skip = h('button', { class: 'btn' }, 'Continuar');
    skip.addEventListener('click', () => { VIEW = 'panel'; buildNav(); render(); });
    sugCard.appendChild(h('div', { class: 'btn-row' }, [skip]));
    area.appendChild(sugCard);
    return;
  }
  // Categoria propuesta: resuelve el mapa (ids o nombres) sobre las categorias.
  const rows = suggestions.map((s) => ({ ...s, category: '' }));
  {
    const map = {
      ...core.CARD_CATEGORY_MAP_DEFAULTS,
      ...((await store.getMeta('cardCategoryMap')) || {}),
    };
    const allCats = await store.getAll('categories');
    for (const row of rows) {
      row.category = core.resolveBankCategory(row.categoriaBanco, map, allCats) || '';
    }
  }
  for (const row of rows) {
    const sel = h('select', { class: 'select' }, [
      h('option', { value: '' }, '\u2014 sin regla \u2014'),
      ...categories.map((c) => h('option', { value: c.name }, c.name)),
    ]);
    sel.value = row.category;
    sel.addEventListener('change', () => { row.category = sel.value; });
    const accept = h('button', { class: 'btn small' }, '\u2713');
    accept.addEventListener('click', async () => {
      if (!row.category) { toast('Elige una categoría primero', false); return; }
      await acceptCardRule(row);
      accept.disabled = true;
      accept.textContent = '\u2713 hecha';
      toast(`Regla '${row.name}' guardada`);
    });
    sugCard.appendChild(h('div', { class: 'tx-row' }, [
      h('div', { class: 'tx-main' }, [
        h('span', { class: 'tx-concept' }, row.name),
        h('span', { class: 'tx-sub' },
          `${row.count} compra${row.count === 1 ? '' : 's'} \u00b7 ${core.fmtEur(Math.abs(row.total))}` +
          ` \u00b7 BBVA: ${row.categoriaBanco || '\u2014'}`),
      ]),
      h('div', { class: 'btn-row' }, [sel, accept]),
    ]));
  }
  const allBtn = h('button', { class: 'btn primary' }, '\u2705 Aceptar todas');
  allBtn.addEventListener('click', async () => {
    let n = 0;
    for (const row of rows) {
      if (row.category) { await acceptCardRule(row); n++; }
    }
    toast(`${n} reglas guardadas`);
    VIEW = 'panel'; buildNav(); render();
  });
  const skipBtn = h('button', { class: 'btn' }, 'Saltar');
  skipBtn.addEventListener('click', () => { VIEW = 'panel'; buildNav(); render(); });
  sugCard.appendChild(h('div', { class: 'btn-row' }, [allBtn, skipBtn]));
  area.appendChild(sugCard);
}

// ---------------------------------------------------------------------------
// Vista: Pendientes (categorizacion)
// ---------------------------------------------------------------------------

async function renderPendientes(main) {
  const categories = await store.getAll('categories');
  const kinds = core.categoryKinds(categories);
  const allTxs = await store.listTransactions();
  const accounts = await store.listAccounts();

  // Calidad de clasificacion: porcentaje de movimientos con categoria valida
  // (sin traspasos confirmados ni candidatos a traspaso sin pareja).
  const flows = core.effectiveFlows(allTxs, accounts);
  const pendings = flows.filter((t) => core.isPendingTx(t, kinds))
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  const classified = flows.length - pendings.length;
  const pct = flows.length ? Math.round((classified / flows.length) * 100) : 100;

  title(main, '🏷️ Pendientes de clasificar', '');
  const quality = card('', h('h2', {}, 'Calidad de clasificación'),
    h('p', { class: 'hint' }, 'Sobre los movimientos que cuentan en ingresos y gastos (sin traspasos confirmados).'));
  quality.appendChild(h('p', { class: 'kpi-value' },
    `${pct}% automático`, ));
  quality.appendChild(h('p', { class: 'hint' },
    `${classified} de ${flows.length} movimientos clasificados. La cola de abajo está ordenada por importe; la regla que guardes se aplica desde entonces.`));
  main.appendChild(quality);

  if (!pendings.length) {
    main.appendChild(card('', h('p', {}, 'Todo categorizado. 🎉')));
    return;
  }
  main.appendChild(h('p', { class: 'subtitle' },
    `${pendings.length} por revisar. También aparecen aquí los traspasos internos sin pareja confirmada: emparejalos en 🔁 Traspasos o reclasifícalos.`));
  for (const txObj of pendings.slice(0, 50)) {
    const account = accounts.find((a) => a.id === txObj.accountId);
    const kindOptions = txObj.amount >= 0 ? ['ingreso'] : ['fijo', 'variable'];
    const sel = h('select', { class: 'select' },
      categories.filter((c) => kindOptions.includes(c.kind))
        .map((c) => h('option', { value: c.name }, c.name)));
    const kw = h('input', { class: 'input', placeholder: 'Regla: palabra clave (opcional)' });
    const btn = h('button', { class: 'btn' }, 'Guardar');
    btn.addEventListener('click', async () => {
      const category = sel.value;
      const catInfo = categories.find((c) => c.name === category);
      await store.updateTransaction(txObj.id, { category, isFixed: catInfo && catInfo.kind === 'fijo' ? 1 : 0 });
      if (kw.value.trim()) {
        const rules = await store.getAll('rules');
        await store.put('rules', {
          id: rules.reduce((m, r) => Math.max(m, r.id), 0) + 1,
          keyword: kw.value.trim(), field: 'all', category,
          kind: catInfo ? catInfo.kind : 'variable', isFixed: catInfo && catInfo.kind === 'fijo' ? 1 : 0,
          priority: 50,
        });
      }
      toast('Clasificado');
      render();
    });
    main.appendChild(card('', [
      h('div', { class: 'tx-row' }, [
        h('div', { class: 'tx-main' }, [
          h('span', { class: 'tx-concept' }, txObj.concept || txObj.detail || '(sin detalle)'),
          h('span', { class: 'tx-sub' },
            `${core.fmtDateEs(txObj.date)} · ${account ? account.name : ''}` +
            `${txObj.category ? ' · ahora: ' + txObj.category : ''}`),
        ]),
        h('span', { class: 'tx-amount ' + (txObj.amount >= 0 ? 'pos' : 'neg') }, core.signEur(txObj.amount) + ' €'),
      ]),
      h('div', { class: 'form' }, [sel, kw, btn]),
    ]));
  }
}

// ---------------------------------------------------------------------------
// Vista: Traspasos
// ---------------------------------------------------------------------------

async function renderTraspasos(main) {
  title(main, '🔁 Traspasos internos',
    'Excluidos de ingresos y gastos. Emparejamiento: importe opuesto entre cuentas propias con ≤ 3 días.');

  const txs = await store.listTransactions();
  const { clear, ambiguous } = core.findPairCandidates(txs, await store.getAll('decisions'));

  const pairsCard = card('', h('h2', {}, 'Emparejamiento entre cuentas'));
  if (clear.length) {
    pairsCard.appendChild(h('p', {}, `${clear.length} pareja(s) clara(s) pendientes de aplicar:`));
    for (const [out, inn] of clear) {
      pairsCard.appendChild(h('div', { class: 'tx-row' }, [
        h('div', { class: 'tx-main' }, [
          h('span', { class: 'tx-concept' },
            `${core.fmtDateEs(out.date)} ${core.signEur(out.amount)} € ↔ ${core.fmtDateEs(inn.date)} ${core.signEur(inn.amount)} €`),
          h('span', { class: 'tx-sub' }, `${out.accountId} ↔ ${inn.accountId}`),
        ]),
      ]));
    }
    const applyBtn = h('button', { class: 'btn primary' }, '✅ Aplicar parejas');
    applyBtn.addEventListener('click', async () => {
      for (const [out, inn] of clear) {
        await store.updateTransaction(out.id, { isPaired: true });
        await store.updateTransaction(inn.id, { isPaired: true });
        await store.put('decisions', { id: `${out.id}|${inn.id}`, txOutId: out.id, txInId: inn.id, decision: 'pair' });
      }
      toast('Parejas aplicadas');
      render();
    });
    pairsCard.appendChild(applyBtn);
  }
  for (const options of ambiguous) {
    const [out0, inn0] = options[0];
    const sel = h('select', { class: 'select' }, options.map(([o, i]) =>
      h('option', { value: `${o.id}|${i.id}` },
        `${core.fmtDateEs(o.date)} ${core.signEur(o.amount)} ↔ ${core.fmtDateEs(i.date)} ${core.signEur(i.amount)}`)));
    pairsCard.appendChild(h('p', { class: 'warn' }, 'Caso dudoso: elige la pareja correcta.'));
    pairsCard.appendChild(sel);
    const b1 = h('button', { class: 'btn primary' }, 'Emparejar');
    const b2 = h('button', { class: 'btn ghost' }, 'No es traspaso');
    b1.addEventListener('click', async () => {
      const [oid, iid] = sel.value.split('|').map(Number);
      await store.updateTransaction(oid, { isPaired: true });
      await store.updateTransaction(iid, { isPaired: true });
      await store.put('decisions', { id: `${oid}|${iid}`, txOutId: oid, txInId: iid, decision: 'pair' });
      render();
    });
    b2.addEventListener('click', async () => {
      const [oid, iid] = sel.value.split('|').map(Number);
      await store.put('decisions', { id: `${oid}|${iid}`, txOutId: oid, txInId: iid, decision: 'not_pair' });
      render();
    });
    pairsCard.appendChild(h('div', { class: 'btn-row' }, [b1, b2]));
  }
  if (!clear.length && !ambiguous.length) {
    pairsCard.appendChild(h('p', {}, 'No hay parejas pendientes de revisión. ✅'));
  }
  main.appendChild(pairsCard);

  const paired = txs.filter((t) => t.isPaired);
  if (paired.length) {
    const pairedCard = card('', h('h2', {}, `Traspasos emparejados (${paired.length})`));
    for (const t of paired) {
      const unpairBtn = h('button', { class: 'btn small ghost' }, 'Desmarcar');
      unpairBtn.addEventListener('click', async () => {
        await store.updateTransaction(t.id, { isPaired: false });
        await store.del('decisions', t.id);
        render();
      });
      pairedCard.appendChild(h('div', { class: 'tx-row' }, [
        h('div', { class: 'tx-main' }, [
          h('span', { class: 'tx-concept' }, t.concept || '(sin detalle)'),
          h('span', { class: 'tx-sub' }, `${core.fmtDateEs(t.date)} · cuenta ${t.accountId}`),
        ]),
        h('span', { class: 'tx-amount ' + (t.amount >= 0 ? 'pos' : 'neg') }, core.signEur(t.amount) + ' €'),
        unpairBtn,
      ]));
    }
    main.appendChild(pairedCard);
  }
}

// ---------------------------------------------------------------------------
// Vista: Mas (cuentas, reglas, copia de seguridad)
// ---------------------------------------------------------------------------

async function renderMas(main) {
  title(main, '⚙️ Ajustes');

  // Cuentas: crear, editar y borrar. El propietario alimenta las vistas del
  // Panel; el formato decide con que extractos encaja cada cuenta.
  const accounts = await store.listAccounts();
  const FORMATOS = [
    ['', 'sin formato'], ['bbva-excel', 'BBVA Excel (cuenta)'],
    ['caixa-csv', 'CaixaBank CSV'], ['bbva-tarjeta', 'BBVA tarjeta'],
  ];
  const accCard = card('', h('h2', {}, 'Cuentas'),
    h('p', { class: 'hint' }, 'El propietario crea su vista en el Panel; el formato filtra las cuentas al importar.'));
  for (const a of accounts) {
    const editBtn = h('button', { class: 'btn small' }, '\u270f\ufe0f');
    editBtn.addEventListener('click', () => {
      fillAccountForm(a);
      accCard.scrollIntoView({ behavior: 'smooth' });
    });
    const del = h('button', { class: 'btn small ghost' }, '\ud83d\uddd1');
    del.addEventListener('click', async () => {
      if (!confirm(`\u00bfEliminar la cuenta '${a.name}' y todos sus movimientos?`)) return;
      const n = await store.deleteAccountCascade(a.id);
      toast(`Cuenta eliminada (${n} movimientos)`);
      render();
    });
    accCard.appendChild(h('div', { class: 'tx-row' }, [
      h('div', { class: 'tx-main' }, [
        h('span', { class: 'tx-concept' }, a.name),
        h('span', { class: 'tx-sub' },
          `${a.bank} \u00b7 ${a.type === 'comun' ? 'común' : a.type}` +
          `${a.owner ? ' \u00b7 ' + a.owner : ''}` +
          `${a.format ? ' \u00b7 ' + a.format : ''}` +
          `${a.iban ? ' \u00b7 ****' + a.iban.slice(-4) : ''}` +
          ` \u00b7 inicial ${core.fmtEur(a.initialBalance)}`),
      ]),
      h('div', { class: 'btn-row' }, [editBtn, del]),
    ]));
  }
  let editingAccountId = null;
  const nName = h('input', { class: 'input', placeholder: 'Nombre' });
  const nBank = h('input', { class: 'input', placeholder: 'Banco' });
  const nIban = h('input', { class: 'input', placeholder: 'IBAN (opcional)' });
  const nType = h('select', { class: 'select' },
    ['personal', 'comun', 'ahorro', 'tarjeta'].map((t) =>
      h('option', { value: t }, t === 'comun' ? 'común' : t)));
  const nOwner = h('input', { class: 'input', placeholder: 'Propietario (para su vista en el Panel)' });
  const nFormat = h('select', { class: 'select' },
    FORMATOS.map(([v, label]) => h('option', { value: v }, label)));
  const nInitial = h('input', { class: 'input', type: 'number', placeholder: 'Saldo inicial', value: '0' });
  const createBtn = h('button', { class: 'btn' }, 'Crear cuenta');
  function fillAccountForm(a) {
    editingAccountId = a ? a.id : null;
    nName.value = a ? a.name : '';
    nBank.value = a ? a.bank : '';
    nIban.value = a && a.iban ? a.iban : '';
    nType.value = a ? a.type : 'personal';
    nOwner.value = a ? (a.owner || '') : '';
    nFormat.value = a ? (a.format || '') : '';
    nInitial.value = a ? String(a.initialBalance ?? 0) : '0';
    createBtn.textContent = a ? 'Guardar cambios' : 'Crear cuenta';
  }
  createBtn.addEventListener('click', async () => {
    if (!nName.value.trim()) { toast('El nombre es obligatorio', false); return; }
    const fields = {
      name: nName.value.trim(), bank: nBank.value.trim() || '-',
      iban: nIban.value.trim() || null, type: nType.value,
      owner: nOwner.value.trim(), format: nFormat.value,
      initialBalance: parseFloat(nInitial.value) || 0,
    };
    if (editingAccountId != null) {
      const acc = accounts.find((a) => a.id === editingAccountId);
      await store.put('accounts', { ...acc, ...fields,
        isCardAccount: acc.isCardAccount || fields.type === 'tarjeta' });
      toast('Cuenta actualizada');
    } else {
      await store.createAccount({ ...fields,
        isCardAccount: fields.type === 'tarjeta' });
      toast('Cuenta creada');
    }
    render();
  });
  accCard.appendChild(h('div', { class: 'form' },
    [nName, nBank, nIban, nType, nOwner, nFormat, nInitial, createBtn]));
  main.appendChild(accCard);

  // Importar configuracion: JSON con cuentas, etiquetas, categorias, reglas
  // y mapa de categoria del banco.
  const cfgCard = card('', h('h2', {}, 'Importar configuración'),
    h('p', { class: 'hint' },
      'JSON con "cuentas", "etiquetas_traspaso", "categorias" (id, nombre, grupo, tipo ingreso/fijo/variable/ahorro/neutra), "reglas" (categoria + lista "contiene"; sin * = palabra o frase completa, con * final = inicio de palabra) y "mapa_categoria_banco". Ejemplo en el repo: docs/config-categorias.json. Se fusiona con lo existente sin duplicar; tus datos reales solo viven en este navegador.'));
  const cfgInput = h('input', { type: 'file', accept: '.json,application/json', class: 'file-input' });
  cfgInput.addEventListener('change', async () => {
    if (!cfgInput.files[0]) return;
    try {
      const config = JSON.parse(await cfgInput.files[0].text());
      const s = await store.mergeConfiguration(config);
      await runPostImport();
      toast(`Configuración: ${s.cuentasCreadas} cuentas creadas y ${s.cuentasActualizadas} actualizadas · ` +
        `${s.categoriasCreadas} categorías creadas y ${s.categoriasActualizadas} actualizadas · ` +
        `${s.reglasAnadidas} reglas añadidas (${s.reglasOmitidas} omitidas por existir) · ` +
        `${s.etiquetasAnadidas + s.etiquetasActualizadas} etiquetas · ${s.mapaActualizados} entradas de mapa`);
      render();
    } catch (err) {
      toast('Configuración no válida: ' + err.message, false);
    }
    cfgInput.value = '';
  });
  cfgCard.appendChild(cfgInput);
  main.appendChild(cfgCard);

  // Categorias: editar nombre, grupo y tipo; anadir y borrar.
  const KINDS = [
    ['variable', 'variable'], ['fijo', 'fijo (gasto recurrente)'],
    ['ingreso', 'ingreso'], ['ahorro', 'ahorro (no cuenta como gasto)'],
    ['neutra', 'neutra (solo con pareja: traspaso interno)'],
  ];
  const cats = (await store.getAll('categories'))
    .sort((a, b) => (a.group || '').localeCompare(b.group || '') || a.name.localeCompare(b.name));
  const catCard = card('', h('h2', {}, `Categorías (${cats.length})`),
    h('p', { class: 'hint' },
      'El tipo decide cómo cuenta cada movimiento: fijo/variable son gastos, ingreso suma a ingresos, ahorro no cuenta como gasto y neutra solo se excluye si el traspaso tiene pareja.'));
  for (const c of cats) {
    const nameIn = h('input', { class: 'input', value: c.name });
    const groupIn = h('input', { class: 'input', value: c.group || '', placeholder: 'Grupo' });
    const kindSel = h('select', { class: 'select' },
      KINDS.map(([v, label]) => h('option', { value: v }, label)));
    kindSel.value = c.kind || 'variable';
    const save = h('button', { class: 'btn small' }, '💾');
    save.addEventListener('click', async () => {
      if (!nameIn.value.trim()) { toast('El nombre no puede quedar vacío', false); return; }
      await store.put('categories', {
        ...c, name: nameIn.value.trim(), group: groupIn.value.trim(),
        kind: kindSel.value, isFixed: kindSel.value === 'fijo' ? 1 : 0,
      });
      toast('Categoría guardada');
      render();
    });
    const del = h('button', { class: 'btn small ghost' }, '✕');
    del.addEventListener('click', async () => {
      const used = (await store.getAll('transactions')).some((t) => t.category === c.name);
      if (!confirm(`¿Eliminar la categoría '${c.name}'?` +
        (used ? ' ATENCIÓN: hay movimientos con esta categoría; quedarán sin categoría válida.' : ''))) return;
      await store.del('categories', c.id);
      toast('Categoría eliminada');
      render();
    });
    catCard.appendChild(h('div', { class: 'tx-row' }, [
      h('div', { class: 'form-inline' }, [nameIn, groupIn, kindSel]),
      h('div', { class: 'btn-row' }, [save, del]),
    ]));
  }
  const newName = h('input', { class: 'input', placeholder: 'Nueva categoría' });
  const newGroup = h('input', { class: 'input', placeholder: 'Grupo' });
  const newKind = h('select', { class: 'select' }, KINDS.map(([v, label]) => h('option', { value: v }, label)));
  const addCat = h('button', { class: 'btn' }, 'Añadir categoría');
  addCat.addEventListener('click', async () => {
    if (!newName.value.trim()) return;
    const all = await store.getAll('categories');
    if (all.some((c) => core.normalizeText(c.name) === core.normalizeText(newName.value))) {
      toast('Ya existe una categoría con ese nombre', false);
      return;
    }
    await store.put('categories', {
      id: all.reduce((m, c) => Math.max(m, c.id), 0) + 1,
      name: newName.value.trim(), group: newGroup.value.trim(),
      kind: newKind.value, isFixed: newKind.value === 'fijo' ? 1 : 0,
    });
    toast('Categoría creada');
    render();
  });
  catCard.appendChild(h('div', { class: 'form' }, [newName, newGroup, newKind, addCat]));
  main.appendChild(catCard);

  // Copia de seguridad.
  const backupCard = card('', h('h2', {}, 'Copia de seguridad'),
    h('p', { class: 'hint' }, 'Los datos viven solo en este navegador: exporta copias de vez en cuando.'));
  const exportBtn = h('button', { class: 'btn primary' }, '⬇️ Exportar copia (JSON)');
  exportBtn.addEventListener('click', async () => {
    const data = await store.exportBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = h('a', { href: URL.createObjectURL(blob),
      download: `finanzas-copia-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.appendChild(a); a.click(); a.remove();
    toast('Copia exportada');
  });
  const importInput = h('input', { type: 'file', accept: '.json', class: 'file-input' });
  importInput.addEventListener('change', async () => {
    if (!importInput.files[0]) return;
    try {
      await store.importBackup(JSON.parse(await importInput.files[0].text()));
      toast('Copia restaurada');
      render();
    } catch (err) {
      toast('Copia no valida: ' + err.message, false);
    }
  });
  backupCard.appendChild(h('div', { class: 'btn-row' }, [exportBtn, importInput]));
  const lastDays = await store.daysSinceLastBackup();
  backupCard.appendChild(h('p', { class: 'hint' }, lastDays == null
    ? 'Nunca has exportado una copia.'
    : `Última copia: hace ${lastDays} día${lastDays === 1 ? '' : 's'}.`));
  main.appendChild(backupCard);

  // Almacenamiento persistente.
  const status = await store.persistentStorageStatus();
  const storageCard = card('', h('h2', {}, 'Almacenamiento'));
  if (!status.supported) {
    storageCard.appendChild(h('p', { class: 'hint' },
      'Este navegador no soporta almacenamiento persistente.'));
  } else {
    storageCard.appendChild(h('p', {}, status.persisted
      ? '✅ Almacenamiento persistente concedido: el navegador no borrará los datos por falta de espacio.'
      : '⚠️ Almacenamiento persistente NO concedido: el navegador podría borrar los datos si necesita espacio.'));
    if (status.usage != null && status.quota) {
      storageCard.appendChild(h('p', { class: 'hint' },
        `Uso: ${(status.usage / 1048576).toFixed(1)} MB de ${(status.quota / 1073741824).toFixed(1)} GB disponibles.`));
    }
    if (!status.persisted) {
      const persistBtn = h('button', { class: 'btn' }, 'Solicitar almacenamiento persistente');
      persistBtn.addEventListener('click', async () => {
        const granted = await store.requestPersistentStorage();
        toast(granted ? 'Almacenamiento persistente concedido' : 'El navegador no lo ha concedido ahora', granted);
        render();
      });
      storageCard.appendChild(persistBtn);
    }
  }
  main.appendChild(storageCard);

  // Reglas.
  const rules = await store.getAll('rules');
  const rulesCard = card('', h('h2', {}, `Reglas de categorización (${rules.length})`),
    h('p', { class: 'hint' },
      'Patrón sobre el texto normalizado (mayúsculas, sin tildes, sin números ni signos). Sin * la palabra o frase debe coincidir completa; con * final coincide como inicio de palabra (TRASPASO* encaja con TRASPASO PROPIO). Se evalúan por prioridad y gana la primera que coincide: manual (50) > tarjeta (60) > configuración (70).'));
  for (const r of rules.sort((a, b) => a.priority - b.priority || a.id - b.id)) {
    const del = h('button', { class: 'btn small ghost' }, '✕');
    del.addEventListener('click', async () => { await store.del('rules', r.id); render(); });
    rulesCard.appendChild(h('div', { class: 'tx-row' }, [
      h('div', { class: 'tx-main' }, [
        h('span', { class: 'tx-concept' }, r.keyword),
        h('span', { class: 'tx-sub' },
          `→ ${r.category} · prioridad ${r.priority}${r.origin ? ' · ' + r.origin : ''}`),
      ]),
      del,
    ]));
  }
  main.appendChild(rulesCard);

  // Mapa editable: categoria BBVA de la tarjeta -> categoria propia.
  // Se guarda en IndexedDB (meta 'cardCategoryMap'); las reglas tienen prioridad.
  {
    const cardMap = { ...core.CARD_CATEGORY_MAP_DEFAULTS,
      ...((await store.getMeta('cardCategoryMap')) || {}) };
    const bankCats = [...new Set([
      ...Object.keys(cardMap),
      ...(await store.getAll('transactions'))
        .map((t) => t.categoria_banco).filter(Boolean),
    ])];
    const catNames = (await store.getAll('categories')).map((c) => c.name);
    const mapCard = card('', h('h2', {}, 'Categorías BBVA tarjeta'),
      h('p', { class: 'hint' },
        'Al importar el extracto de la tarjeta BBVA, su categoría sugiere una tuya (las reglas tienen prioridad). "Sin asignar" deja el movimiento en Pendientes.'));
    for (const bankCat of bankCats) {
      const sel = h('select', { class: 'select' }, [
        h('option', { value: '' }, '\u2014 sin asignar (Pendientes) \u2014'),
        ...catNames.map((n) => h('option', { value: n }, n)),
      ]);
      sel.value = core.resolveBankCategory(bankCat, cardMap,
        await store.getAll('categories')) || '';
      sel.addEventListener('change', async () => {
        const m = (await store.getMeta('cardCategoryMap')) || {};
        m[bankCat] = sel.value;
        await store.setMeta('cardCategoryMap', m);
        toast('Mapa de categorías guardado');
      });
      mapCard.appendChild(h('div', { class: 'tx-row' }, [
        h('span', { class: 'tx-concept' }, bankCat), sel,
      ]));
    }
    main.appendChild(mapCard);
  }

  // Etiquetas de traspaso (configuracion local: viven solo en este navegador).
  const labels = await store.getAll('labels');
  const labelsCard = card('', h('h2', {}, `Etiquetas de traspaso (${labels.length})`),
    h('p', { class: 'hint' },
      'Texto buscado en concepto y detalle. "Interno" excluye el movimiento de ingresos y gastos; "Gasto real" lo cuenta. Se guardan solo en este navegador.'));
  for (const label of labels) {
    const toggle = h('button', { class: 'btn small' },
      label.treatment === 'interno' ? 'interno' : 'gasto real');
    toggle.addEventListener('click', async () => {
      await store.put('labels', { ...label, treatment: label.treatment === 'interno' ? 'gasto' : 'interno' });
      await runPostImport();
      render();
    });
    const del = h('button', { class: 'btn small ghost' }, '✕');
    del.addEventListener('click', async () => {
      await store.del('labels', label.id);
      await runPostImport();
      render();
    });
    labelsCard.appendChild(h('div', { class: 'tx-row' }, [
      h('span', { class: 'tx-concept' }, label.label),
      toggle, del,
    ]));
  }
  const newLabel = h('input', { class: 'input', placeholder: 'Nueva etiqueta' });
  const addBtn = h('button', { class: 'btn' }, 'Añadir');
  addBtn.addEventListener('click', async () => {
    if (!newLabel.value.trim()) return;
    await store.put('labels', {
      id: labels.reduce((m, l) => Math.max(m, l.id), 0) + 1,
      label: newLabel.value.trim().toUpperCase(), treatment: 'interno', field: 'all',
    });
    await runPostImport();
    render();
  });
  labelsCard.appendChild(h('div', { class: 'form' }, [newLabel, addBtn]));
  main.appendChild(labelsCard);
}

/**
 * charts.js — Graficos con Chart.js (lib/chart.umd.min.js, incluido en el
 * proyecto: sin peticiones a terceros en tiempo de ejecucion).
 *
 * API (igual que la implementacion SVG anterior):
 *   barLineChart(container, labels, series)  — barras agrupadas + linea
 *   donutChart(container, labels, values)    — donut con leyenda
 *   lineChart(container, series)             — lineas temporales
 */

'use strict';

const PALETTE = [
  '#2e7d32', '#c62828', '#1565c0', '#ef6c00', '#6a1b9a', '#00838f',
  '#ad1457', '#5d4037', '#9e9d24', '#455a64', '#7cb342', '#f9a825',
];

function getChart() {
  const Chart = globalThis.Chart;
  if (!Chart) throw new Error('Chart.js no esta cargado: falta lib/chart.umd.min.js');
  return Chart;
}

const BASE_OPTIONS = {
  responsive: true,
  maintainAspectRatio: true,
  aspectRatio: 1.4,
  plugins: {
    legend: { labels: { font: { size: 10 }, boxWidth: 12 } },
    tooltip: { bodyFont: { size: 11 }, titleFont: { size: 11 } },
  },
  scales: {
    x: { ticks: { font: { size: 9 }, maxRotation: 0, autoSkip: true } },
    y: { ticks: { font: { size: 9 } } },
  },
};

function render(container, config) {
  container.innerHTML = '';
  const canvas = document.createElement('canvas');
  container.appendChild(canvas);
  const Chart = getChart();
  return new Chart(canvas, config);
}

/** Barras agrupadas (+ series con type:'line' superpuestas). */
export function barLineChart(container, labels, series) {
  if (!series.some((s) => s.values.some((v) => isFinite(v)))) {
    container.innerHTML = '';
    container.textContent = 'Sin datos.';
    return;
  }
  const datasets = series.map((s, i) =>
    s.type === 'line'
      ? {
          type: 'line', label: s.name, data: s.values,
          borderColor: s.color || PALETTE[(i + 2) % PALETTE.length],
          backgroundColor: s.color || PALETTE[(i + 2) % PALETTE.length],
          borderWidth: 2, pointRadius: 2, tension: 0.3,
        }
      : {
          type: 'bar', label: s.name, data: s.values,
          backgroundColor: s.color || PALETTE[i % PALETTE.length],
          borderRadius: 4,
        });
  render(container, {
    type: 'bar',
    data: { labels, datasets },
    options: { ...BASE_OPTIONS, interaction: { mode: 'index', intersect: false } },
  });
}

/** Donut con leyenda (importes incluidos en la leyenda). */
export function donutChart(container, labels, values) {
  const total = values.reduce((a, b) => a + b, 0);
  if (!total) {
    container.innerHTML = '';
    container.textContent = 'Sin gastos en el mes seleccionado.';
    return;
  }
  const displayLabels = labels.map((l, i) =>
    `${l} — ${values[i].toFixed(2)} € (${Math.round((values[i] / total) * 100)} %)`);
  render(container, {
    type: 'doughnut',
    data: {
      labels: displayLabels,
      datasets: [{
        data: values,
        backgroundColor: values.map((_, i) => PALETTE[i % PALETTE.length]),
        borderWidth: 1,
      }],
    },
    options: {
      responsive: true, maintainAspectRatio: true, aspectRatio: 1.2,
      cutout: '55%',
      plugins: {
        legend: { position: 'bottom', labels: { font: { size: 10 }, boxWidth: 12 } },
        tooltip: { bodyFont: { size: 11 }, titleFont: { size: 11 } },
      },
    },
  });
}

/** Lineas temporales: series [{name, points:[{x:'YYYY-MM-DD', y}], color?}]. */
export function lineChart(container, series) {
  const allDates = [...new Set(series.flatMap((s) => s.points.map((p) => p.x)))].sort();
  if (!allDates.length) {
    container.innerHTML = '';
    container.textContent = 'Sin datos.';
    return;
  }
  const datasets = series.map((s, i) => ({
    label: s.name,
    data: allDates.map((d) => {
      const point = s.points.find((p) => p.x === d);
      return point ? point.y : null;
    }),
    borderColor: s.color || PALETTE[i % PALETTE.length],
    backgroundColor: s.color || PALETTE[i % PALETTE.length],
    borderWidth: 2, pointRadius: 2, tension: 0.25,
    spanGaps: true,
  }));
  render(container, {
    type: 'line',
    data: { labels: allDates, datasets },
    options: { ...BASE_OPTIONS, interaction: { mode: 'index', intersect: false } },
  });
}

# 🏠 Finanzas del hogar — PWA para móvil

Aplicación web instalable (PWA) para gestionar las finanzas de un hogar desde
el **móvil**, a partir de los extractos de BBVA y CaixaBank. **Los datos viven
solo en tu teléfono** (IndexedDB del navegador): no hay servidor, no hay nube,
nada sale del dispositivo. Funciona offline y se instala como una app más.

Se sirve gratis con **GitHub Pages** desde este mismo repositorio.

## Ponerla en marcha desde el móvil (una vez, ~2 minutos)

1. Abre el repositorio en el navegador: `github.com/migarciavaldes/finanzas-dashboard`
2. **Settings → Pages** (en la pestaña ⚙️ del repo).
3. En *Build and deployment*: Source = **Deploy from a branch**, Branch = **`main`**, Folder = **`/docs`** → **Save**.
4. Espera 1-2 minutos y abre: `https://migarciavaldes.github.io/finanzas-dashboard/`
5. En el navegador del móvil: **"Añadir a pantalla de inicio"** (iOS: Compartir → Añadir a pantalla de inicio; Android: menú ⋮ → Instalar aplicación). Se instala con icono propio y funciona offline.

> Si más adelante cambias de idea y prefieres datos en tu ordenador, la versión
> Python (Streamlit) del MVP sigue en este repo como referencia (`app.py`,
> `db.py`, `importers/`...).

## Uso

1. **⚙️ Más → Cuentas**: crea tus cuentas (BBVA personal, CaixaBank personal,
   CaixaBank común con dos titulares...). El saldo inicial es el **anterior al
   primer extracto** que importarás de esa cuenta (último saldo del extracto
   menos la suma de sus importes; la app de ejemplo lo calcula sola).
2. **📥 Importar**: sube el extracto.
   - **BBVA**: Excel con la hoja `Informe BBVA`. Cabecera detectada por la fila
     con `Fecha valor`; segunda columna `Divisa` renombrada a `Divisa_saldo`;
     reglas sobre `Concepto` y `Movimiento` (incluidos Bizum `Compra:`,
     `Recibido:`, `ENVIADO:`); `Recibo tarjeta crédito` marcado como cuenta
     aparte.
   - **Tarjeta BBVA**: Excel con la misma hoja `Informe BBVA` pero sin
     `Fecha valor` ni saldo (columnas `Fecha`, `Concepto`, `Movimiento`,
     `Importe`, `Divisa`); se detecta solo. `Movimiento` es la categoría BBVA
     y se usa como sugerencia con un mapa editable en **Más → Categorías BBVA
     tarjeta** (las reglas tienen prioridad; "No categorizable" y "Pendiente
     de categorizar" van a Pendientes). El pago `RECIBO MES ANTERIOR` se
     empareja con el cargo `Recibo tarjeta crédito` de BBVA (importe opuesto,
     hasta 7 días) y ambos se excluyen de ingresos y gastos; los demás abonos
     restan del gasto de su categoría.
   - **CaixaBank**: CSV `;` UTF-8 con BOM. Cuenta identificada por el **IBAN**
     de los metadatos (si no existe, se crea en el momento; dos titulares
     sugieren cuenta común); `PAG NOMINAS` tratado como salida; números de
     comercio eliminados (`DIA 16165` → `DIA`); importe con punto decimal y
     saldo `14.998,15EUR`.
   - Se valida la cadena de saldos (`saldo[i+1] + importe[i] = saldo[i]`) y el
     "Saldo disponible" de la cabecera, con avisos de saltos por fecha.
   - **Deduplicación por huella** (cuenta + fecha + concepto + detalle +
     importe + saldo + n.º de ocurrencia): recargar un fichero solo guarda lo
     nuevo; los movimientos idénticos legítimos del mismo día se conservan.
   - Revisión compacta antes de guardar (desmarca lo que no quieras).
3. **🏷️ Pendientes**: clasifica lo que las reglas no cubran; la palabra clave
   que escribas se guarda como regla para el futuro.
4. **🔁 Traspasos**: emparejamiento entre cuentas por importe opuesto y
   ≤ 3 días sin depender del texto; los dudosos se confirman a mano y la
   decisión se recuerda. Las etiquetas de traspaso (incluidas las personales)
   se configuran en **⚙️ Más → Etiquetas de traspaso** y se guardan solo en
   tu navegador, nunca en el repositorio.
5. **📊 Panel**: vistas Hogar/Personal/Común, KPIs del mes con variación frente
   al mes anterior (ingresos, gastos, ahorro, tasa, liquidez, meses de
   colchón), 3 gráficos y últimos movimientos.
6. **⚙️ Más → Copia de seguridad**: exporta/importa todo a un fichero JSON.
   Haz copias de vez en cuando: los datos viven en el navegador del teléfono y
   se pierden si borras los datos de navegación de la app sin exportar antes.

## Privacidad y PWA

- Sin servidor y sin peticiones a terceros en tiempo de ejecución: **SheetJS**
  (`lib/xlsx.full.min.js`) y **Chart.js** (`lib/chart.umd.min.js`) van incluidos
  en el proyecto, con rutas relativas (compatible con Pages bajo
  `/nombre-del-repo/`). Sin analítica ni fuentes externas (tipografías del
  sistema).
- **Service worker** con caché de la app para uso offline y aviso integrado
  "Hay una versión nueva, recargar" cuando publicas cambios (sube
  `CACHE_VERSION` en `sw.js`).
- **Almacenamiento persistente**: se solicita `navigator.storage.persist()` al
  abrir y en ⚙️ Más se muestra si está concedido y el espacio usado.
- **Recordatorio de copia**: si pasan más de 30 días desde la última
  exportación JSON (o nunca se exportó), la app avisa al abrirla.
- El `.gitignore` excluye `*.db`, `data/`, `extractos/`, `*.xlsx`, `*.csv` y
  `*.pdf`: ningún extracto ni base de datos puede acabar en el repo.

## Desarrollo y tests

La lógica (parsers, deduplicación, traspasos, categorización, analítica) está
en `docs/js/core.js` como funciones puras, testeada con Node:

```bash
npm test    # genera extractos ficticios y ejecuta node --test tests/
```

Estructura:

```
docs/                      # PWA (se sirve en GitHub Pages)
├── index.html             # App de una pagina
├── manifest.webmanifest   # Instalable (iconos 192/512, standalone, colores)
├── sw.js                  # Service worker (offline + aviso de version nueva)
├── lib/                   # SheetJS y Chart.js incluidos (sin CDN)
├── css/app.css
├── js/
│   ├── core.js            # Logica pura (testada): normalizacion, parsers,
│   │                      #   validacion de saldos, huellas, reglas,
│   │                      #   traspasos, KPIs
│   ├── xlsx.js            # Lector .xlsx sin dependencias (zip + inflate)
│   ├── store.js           # IndexedDB + copia de seguridad JSON
│   ├── charts.js          # Graficos SVG (barras, donut, lineas)
│   └── app.js             # Vistas e interfaz movil
└── icons/
tests/test_core.mjs        # Tests de la logica con extractos de ejemplo
scripts/generar_datos_ejemplo.py   # Extractos ficticios (BBVA + CaixaBank x2)
app.py, db.py, importers/, categorizer.py, transfers.py, analytics.py
                           # Version Python (Streamlit) del MVP, de referencia
```

## Siguientes pasos

- Corrección de importes/fechas en la revisión de importación.
- PDF de la tarjeta de crédito BBVA (pdf.js) y exclusión del doble conteo.
- Dashboard completo: top comercios, fijos vs variables, recurrentes, alertas,
  presupuestos.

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
   - **Motor de reglas**: el texto se normaliza (mayúsculas, sin acentos, sin
     dígitos ni signos, caracteres rotos reparados) y se busca en
     `Concepto`+`Movimiento` (BBVA cuenta) o solo en `Concepto` (CaixaBank y
     tarjeta). Un patrón sin `*` coincide como **palabra o frase completa**
     (`DIA` no encaja con `DIETA`); con `*` final coincide como **inicio de
     palabra** (`TRASPASO*` encaja con `TRASPASO PROPIO`). Se evalúan por
     prioridad y gana la primera que coincide: manual (50) > tarjeta (60) >
     configuración (70) > categoría BBVA > Por clasificar. Las categorías
     tienen **grupo y tipo** (ingreso / fijo / variable / ahorro / neutra):
     "Ahorro e inversión" no cuenta como gasto y "Traspasos internos" solo se
     excluye si el movimiento tiene pareja entre cuentas propias (sin pareja
     pasa a Por clasificar). Un abono en una categoría de gasto resta del
     gasto. En **🏷️ Pendientes** verás el porcentaje de clasificación
     automática y la cola ordenada por importe.
   - **Configuración por JSON**: en **⚙️ Más → Importar configuración** puedes
     importar un JSON con `cuentas`, `etiquetas_traspaso`, `categorias`,
     `reglas` y `mapa_categoria_banco`; se fusiona con lo existente sin
     duplicar. Hay un **ejemplo ficticio** en
     [`docs/config-categorias.json`](docs/config-categorias.json): descárgalo,
     sustituye sus patrones por los tuyos e impórtalo desde Ajustes. **Tu
     configuración real vive solo en el navegador (IndexedDB) y entra en la
     copia de seguridad JSON; no la subas nunca a un repositorio.**
   - **Aprendizaje desde la tarjeta**: tras importarla se ofrecen reglas
     sugeridas por comercio (número de compras, importe total, categoría BBVA
     y categoría propuesta editable), ordenadas por importe. Al aceptarlas se
     guardan con origen "tarjeta" y se aplican a todas las cuentas. Los
     comercios se normalizan (sin números ni signos) y encajan por **prefijo
     de al menos 10 caracteres**, para cubrir los nombres truncados de
     CaixaBank ("HEREDEROS DE J CO" → "HEREDEROS DE J COLMENA"). Prioridad:
     regla manual > regla aprendida de la tarjeta > categoría BBVA > cola de
     pendientes (ordenada por importe).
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
### Configuracion por JSON (sin datos personales en el codigo)

En **Mas -> Importar configuracion** puedes cargar un JSON con tus cuentas y
etiquetas de traspaso; se fusiona con lo existente sin duplicar y entra en la
copia de seguridad. Ejemplo con datos ficticios:

```json
{
  "cuentas": [
    { "nombre": "Cuenta personal 1", "banco": "BBVA", "tipo": "personal",
      "propietario": "Titular A", "formato": "bbva-excel" },
    { "nombre": "Cuenta personal 2", "banco": "CaixaBank", "tipo": "personal",
      "propietario": "Titular B", "formato": "caixa-csv",
      "iban": "ES91 2100 0418 4502 0005 1332" },
    { "nombre": "Cuenta comun", "banco": "CaixaBank", "tipo": "comun",
      "propietario": "", "formato": "caixa-csv",
      "iban": "ES76 2100 1234 5612 3456 7890" },
    { "nombre": "Tarjeta de credito (BBVA)", "banco": "BBVA", "tipo": "tarjeta",
      "propietario": "Titular A", "formato": "bbva-tarjeta" }
  ],
  "etiquetas_traspaso": [
    { "texto": "TRASPASO PROPIO", "tratamiento": "interno" },
    { "texto": "AHORRO MENSUAL", "tratamiento": "interno" }
  ]
}
```

- Las cuentas se emparejan por **IBAN** (o nombre+banco) y se actualizan; las
  nuevas se crean.
- En **Mas -> Cuentas** tambien puedes crearlas, editarlas y borrarlas a mano,
  con propietario y formato (`bbva-excel`, `caixa-csv`, `bbva-tarjeta`).
- El **Panel** ofrece una vista por propietario (los nombres salen de la
  configuracion) ademas de Hogar y Comun.
- Cada importacion se guarda como un **lote**: en **Importar -> Ultimas
  importaciones** hay un boton **Deshacer** que elimina sus movimientos y los
  emparejamientos que creo.
- Antes de confirmar una importacion se muestra un resumen: cuenta, rango de
  fechas, movimientos nuevos, duplicados que se omitiran y saldo final (o, en
  la tarjeta, pagos emparejados y sin emparejar, porque ese formato no trae
  saldo).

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

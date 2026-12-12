"""Genera datos de ejemplo ficticios con el formato de cada banco.

Crea en ``extractos/``:

- ``bbva_personal_ejemplo.xlsx``: Excel con hoja 'Informe BBVA' (filas de
  titulo, cabecera con 'Fecha valor', dos columnas 'Divisa', fechas
  dd/mm/aaaa, del mas reciente al mas antiguo).
- ``caixabank_personal_ejemplo.csv``: CSV ';' UTF-8 con BOM, un titular.
- ``caixabank_comun_ejemplo.csv``: CSV ';' UTF-8 con BOM, dos titulares
  (el nombre ocupa dos lineas).

Uso:  python scripts/generar_datos_ejemplo.py
"""

from __future__ import annotations

import csv
import sys
from datetime import date, timedelta
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
OUT = BASE / "extractos"


def fmt_date(d: date) -> str:
    return d.strftime("%d/%m/%Y")


def fmt_es_amount(value: float) -> str:
    """Formato espanol con coma decimal: -1.234,56."""
    sign = "-" if value < 0 else ""
    text = f"{abs(value):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")
    return f"{sign}{text}"


def fmt_caixa_saldo(value: float) -> str:
    """Saldo CaixaBank: '14.998,15EUR'."""
    return f"{fmt_es_amount(value)}EUR"


# ---------------------------------------------------------------------------
# BBVA
# ---------------------------------------------------------------------------

BBVA_TITLE_ROWS = [
    ["INFORME DE MOVIMIENTOS", "", "", "", "", "", "", "", ""],
    ["BBVA - Cuenta Personal", "", "", "", "", "", "", "", ""],
    ["Periodo: 01/03/2025 - 31/05/2025", "", "", "", "", "", "", "", ""],
]

# (fecha, concepto, movimiento, importe, disponible)
# Del mas reciente al mas antiguo, como exporta BBVA. El saldo se calcula de
# abajo hacia arriba a partir del saldo final conocido.
BBVA_ROWS: list[tuple[str, str, float]] = [
    ("31/05/2025", "Pago de adeudo directo sepa", "IBERDROLA SUMINISTROS | FACTURA MAYO", -78.40),
    ("30/05/2025", "Compra con tarjeta", "SUPERMERCADO DIA S.A.", -64.25),
    ("29/05/2025", "Bizum", "Compra: TELEPIZZA", -18.90),
    ("28/05/2025", "Transferencia realizada", "GASTO SEMANA", -450.00),
    ("27/05/2025", "Abono de nómina", "EMPRESA TALLERES SL | NOMINA MAYO", 1895.60),
    ("26/05/2025", "Bizum", "Recibido: LUIS SERRA", 35.00),
    ("25/05/2025", "Recibo tarjeta crédito", "IMPORTANTE: SU TARJETA", -231.45),
    ("24/05/2025", "Pago con tarjeta", "MERCADONA MADRID", -92.10),
    ("23/05/2025", "Comisión", "COMISIÓN MANTENIMIENTO CUENTA", -3.50),
    ("22/05/2025", "Pago de adeudo directo sepa", "SEGURO HOGAR MAPFRE | RECIBO 05", -42.80),
    ("21/05/2025", "Transferencia realizada", "MUEBLES DEL ESTE", -120.00),
    ("20/05/2025", "Bizum", "ENVIADO: MARIA LOPEZ", -25.00),
    ("19/05/2025", "Amortización préstamo", "AMORTIZACION PRESTAMO COCHE", -215.30),
    ("18/05/2025", "Impuesto", "IMPUESTO VEHICULO DGT", -68.15),
    ("15/05/2025", "Reintegro cajero", "CAJERO C/ ALMAGRO 12", -100.00),
    ("05/05/2025", "Transferencia realizada", "Aportacion ahorro conjunto", -400.00),
    ("02/05/2025", "Compra con tarjeta", "FARMACIA CENTRAL", -23.75),
    ("30/04/2025", "Pago de adeudo directo sepa", "MOVISTAR TELEFONIA | FACTURA ABRIL", -55.99),
    ("29/04/2025", "Bizum", "Compra: GLOVO", -22.40),
    ("28/04/2025", "Transferencia realizada", "GASTO SEMANA", -300.00),
    ("27/04/2025", "Abono de nómina", "EMPRESA TALLERES SL | NOMINA ABRIL", 1895.60),
    ("26/04/2025", "Pago con tarjeta", "ZARA HOGAR", -76.50),
    ("25/04/2025", "Recibo tarjeta crédito", "IMPORTANTE: SU TARJETA", -198.30),
    ("24/04/2025", "Pago de adeudo directo sepa", "COMUNIDAD PROPietarios C/ SOL | 2T", -110.00),
    ("23/04/2025", "Bizum", "Recibido: PEDRO SANZ", 50.00),
    ("22/04/2025", "Comisión", "COMISIÓN SACACIÓN CAJERO", -1.20),
    ("21/04/2025", "Transferencia realizada", "GASTO SEMANA", -450.00),
    ("18/04/2025", "Amortización préstamo", "AMORTIZACION PRESTAMO COCHE", -215.30),
    ("05/04/2025", "Pago con tarjeta", "LIDL SUPERMERCADOS", -81.35),
    ("30/03/2025", "Pago de adeudo directo sepa", "IBERDROLA SUMINISTROS | FACTURA ABRIL", -71.20),
    ("27/03/2025", "Abono de nómina", "EMPRESA TALLERES SL | NOMINA MARZO", 1895.60),
    ("26/03/2025", "Bizum", "Compra: CINEPLEX", -19.50),
    ("25/03/2025", "Recibo tarjeta crédito", "IMPORTANTE: SU TARJETA", -175.20),
    ("24/03/2025", "Pago con tarjeta", "MERCADONA MADRID", -88.60),
    ("21/03/2025", "Amortización préstamo", "AMORTIZACION PRESTAMO COCHE", -215.30),
    ("15/03/2025", "Transferencia realizada", "GASTO SEMANA", -450.00),
]

BBVA_FINAL_BALANCE = 4128.75  # saldo despues del movimiento mas antiguo


# ---------------------------------------------------------------------------
# BBVA tarjeta (Excel sin saldo ni fecha valor)
# ---------------------------------------------------------------------------

BBVA_CARD_TITLE_ROWS = [
    ["INFORME DE MOVIMIENTOS", "", "", "", "", ""],
    ["BBVA - Tarjeta de crédito", "", "", "", "", ""],
]

# (fecha, concepto, movimiento, importe) — del mas reciente al mas antiguo.
# 'Movimiento' es la categoria que asigna BBVA. El RECIBO MES ANTERIOR del
# 28/05 es el pago del cargo 'Recibo tarjeta credito' del 25/05 en BBVA.
BBVA_CARD_ROWS: list[tuple[str, str, str, float]] = [
    ("30/05/2025", "TB PR APLICACION", "Ocio", -12.99),
    ("28/05/2025", "RECIBO MES ANTERIOR", "", 231.45),
    ("27/05/2025", "RESTAURANTE LA ESQUINA", "Ocio", -34.20),
    ("26/05/2025", "ABONO NOMINA EXTRA", "Otros ingresos", 100.00),
    ("25/05/2025", "TIENDA ROPA SUR", "Compras", -59.95),
    ("24/05/2025", "TRANSPORTE METRO", "Transporte", -12.40),
    ("23/05/2025", "FARMACIA CENTRAL", "Salud y belleza", -8.15),
    ("22/05/2025", "BONIFICACION PACK VIAJES", "Viajes", 15.00),
    ("21/05/2025", "HOGAR BRICORAMA", "Hogar", -27.30),
    ("20/05/2025", "CAJERO 24H", "Efectivo y servicios bancarios", -50.00),
    ("19/05/2025", "ASOCIACION VECINOS", "Asociaciones y organizaciones", -20.00),
    ("18/05/2025", "COMPRA SIN CATEGORIA", "No categorizable", -9.99),
]


def build_bbva_card_excel(path: Path) -> None:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "Informe BBVA"
    for row in BBVA_CARD_TITLE_ROWS:
        ws.append(row)
    ws.append(["Fecha", "Concepto", "Movimiento", "Importe", "Divisa"])
    for fecha, concepto, movimiento, importe in BBVA_CARD_ROWS:
        ws.append([fecha, concepto, movimiento, fmt_es_amount(importe), "EUR"])
    wb.save(path)


def build_bbva_excel(path: Path) -> None:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "Informe BBVA"
    for row in BBVA_TITLE_ROWS:
        ws.append(row)
    ws.append([
        "Fecha valor", "Fecha", "Concepto", "Movimiento", "Importe",
        "Divisa", "Disponible", "Divisa", "Observaciones",
    ])
    # Saldo tras cada movimiento: se recorre del mas antiguo al mas reciente.
    computed = []
    running = BBVA_FINAL_BALANCE
    for fecha, concepto, movimiento, importe in reversed(BBVA_ROWS):
        running += importe
        computed.append((fecha, concepto, movimiento, importe, running))
    # Escritura del mas reciente al mas antiguo, como exporta BBVA.
    for fecha, concepto, movimiento, importe, saldo in reversed(computed):
        d = date.fromisoformat(f"{fecha[6:]}-{fecha[3:5]}-{fecha[:2]}")
        ws.append([
            fmt_date(d + timedelta(days=1)),
            fecha, concepto, movimiento, fmt_es_amount(importe),
            "EUR", fmt_es_amount(saldo), "EUR", "",
        ])
    wb.save(path)


# ---------------------------------------------------------------------------
# CaixaBank
# ---------------------------------------------------------------------------

CAIXA_PERSONAL_META = [
    "CaixaBank, S.A.",
    "Titular;ANA TORRES LARA",
    "IBAN;ES91 2100 0418 4502 0005 1332",
    "Periodo;01/04/2025 - 31/05/2025",
    "Saldo disponible;" + fmt_caixa_saldo(14998.15),
    "",
]
CAIXA_PERSONAL_HEADER = "Concepto;Fecha;Importe;Saldo"

# (concepto, fecha, importe) — del mas reciente al mas antiguo.
CAIXA_PERSONAL_ROWS = [
    ("PAG NOMINAS MARIA", "30/05/2025", -950.00),
    ("TGSS.COTIZACION", "28/05/2025", -212.40),
    ("DIA 16165", "27/05/2025", -45.30),
    ("BIZUM ENVIADO", "26/05/2025", -30.00),
    ("REINT.CAJERO", "25/05/2025", -60.00),
    ("NOMINA EMPRESA", "27/05/2025", 1650.00),
    ("PAGO CON TARJETA", "24/05/2025", -38.20),
    ("DEVOLUCION COMPRA", "23/05/2025", 38.20),
    ("MERCADONA", "22/05/2025", -71.85),
    ("RECIBO DOMICILIADO AGUAS", "21/05/2025", -48.60),
    ("TRASPASO PROPIO Marzo", "15/05/2025", -250.00),
    ("NOMINA EMPRESA", "28/04/2025", 1650.00),
    ("PAG NOMINAS MARIA", "30/04/2025", -950.00),
    ("TGSS.COTIZACION", "28/04/2025", -212.40),
    ("CARREFOUR 08112", "26/04/2025", -95.40),
    ("BIZUM RECIBIDO", "24/04/2025", 25.00),
    ("TRANSFERENCIAS RECIBIDAS", "20/04/2025", 120.00),
    ("PAGO CON TARJETA", "18/04/2025", -19.99),
    ("EXTRACTO COMISIONES", "15/04/2025", -0.85),
    ("COMERCIOS VARIOS Gafas", "12/04/2025", -89.00),
]

CAIXA_COMUN_META = [
    "CaixaBank, S.A.",
    "Titular;ANA TORRES LARA",
    "LUIS SERRA MONTES",
    "IBAN;ES76 2100 1234 5612 3456 7890",
    "Periodo;01/04/2025 - 31/05/2025",
    "Saldo disponible;" + fmt_caixa_saldo(8450.30),
    "",
]
CAIXA_COMUN_HEADER = "Concepto;Fecha;Importe;Saldo"

CAIXA_COMUN_ROWS = [
    ("ALQUILER PISO C/ SOL", "01/05/2025", -850.00),
    ("PAGO TRANSFERENCIAS", "02/05/2025", -450.00),
    ("COMUNIDAD PROPIETARIOS", "03/05/2025", -110.00),
    ("MERCADONA", "05/05/2025", -102.35),
    ("SUPERMERCADO CONSUM", "08/05/2025", -67.80),
    ("RECIBO DOMICILIADO ENDESA", "10/05/2025", -95.20),
    ("NOMINA EMPRESA CONYUGE", "27/05/2025", 1450.00),
    ("TRANSFERENCIAS RECIBIDAS", "06/05/2025", 400.00),
    ("BIZUM ENVIADO", "26/05/2025", -45.00),
    ("PAGO CON TARJETA", "24/05/2025", -54.10),
    ("MERCADONA", "22/05/2025", -93.40),
    ("ALQUILER PISO C/ SOL", "01/04/2025", -850.00),
    ("TRASPASO PROPIO", "14/04/2025", -250.00),
    ("SUPERMERCADO CONSUM", "08/04/2025", -72.15),
    ("RECIBO DOMICILIADO ENDESA", "10/04/2025", -88.75),
    ("NOMINA EMPRESA CONYUGE", "28/04/2025", 1450.00),
    ("PAGO CON TARJETA", "24/04/2025", -31.60),
    ("COMERCIOS VARIOS Zapateria", "17/04/2025", -48.90),
]



def build_caixa_csv(
    path: Path, meta: list[str], header: str, rows: list[tuple[str, str, float]],
    saldo_disponible: float,
) -> None:
    """Escribe el CSV con BOM, del mas reciente al mas antiguo, con el saldo
    coherente: se ordena por fecha, se parte del saldo disponible de la
    cabecera y se retrocede movimiento a movimiento."""
    def key(row: tuple[str, str, float]) -> tuple:
        d, m, y = row[1].split("/")
        return (int(y), int(m), int(d))

    chrono = sorted(rows, key=key)  # del mas antiguo al mas reciente
    balances: dict[int, float] = {}
    running = saldo_disponible
    for idx in range(len(chrono) - 1, -1, -1):
        balances[idx] = running
        running -= chrono[idx][2]  # saldo ANTES de este movimiento
    computed = [
        (concepto, fecha, importe, balances[i])
        for i, (concepto, fecha, importe) in enumerate(chrono)
    ]
    ordered = list(reversed(computed))
    with open(path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh, delimiter=";")
        for line in meta:
            fh.write(line + "\n")
        fh.write(header + "\n")
        for concepto, fecha, importe, saldo in ordered:
            # Importe CaixaBank con punto decimal (-79.53).
            fh.write(f"{concepto};{fecha};{importe:.2f};{fmt_caixa_saldo(saldo)}\n")
        fh.write(";;;\n")
        fh.write(";;;\n")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    bbva_path = OUT / "bbva_personal_ejemplo.xlsx"
    build_bbva_excel(bbva_path)
    card_path = OUT / "bbva_tarjeta_ejemplo.xlsx"
    build_bbva_card_excel(card_path)
    saldo_personal = 14998.15
    saldo_comun = 8450.30
    caixa_personal = OUT / "caixabank_personal_ejemplo.csv"
    build_caixa_csv(caixa_personal, CAIXA_PERSONAL_META, CAIXA_PERSONAL_HEADER,
                    CAIXA_PERSONAL_ROWS, saldo_personal)
    caixa_comun = OUT / "caixabank_comun_ejemplo.csv"
    build_caixa_csv(caixa_comun, CAIXA_COMUN_META, CAIXA_COMUN_HEADER,
                    CAIXA_COMUN_ROWS, saldo_comun)
    print(f"Generados:\n  {bbva_path}\n  {card_path}\n  {caixa_personal}\n  {caixa_comun}")


if __name__ == "__main__":
    sys.exit(main())

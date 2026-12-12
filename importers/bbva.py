"""Importador del formato BBVA (Excel, hoja "Informe BBVA").

Reglas del formato:
- Filas de titulo al principio: se detecta la cabecera buscando la fila que
  contiene "Fecha valor".
- Columnas: Fecha valor, Fecha, Concepto, Movimiento, Importe, Divisa,
  Disponible, Divisa (renombrada a "Divisa_saldo"), Observaciones.
- Fechas como texto dd/mm/aaaa (dayfirst); el mes del movimiento es el de
  "Fecha", no el de "Fecha valor".
- Importe positivo = ingreso, negativo = gasto.
- "Concepto" = tipo de operacion; "Movimiento" = detalle. Las reglas buscan en
  ambos campos.
- "Recibo tarjeta credito" se trata como una cuenta aparte "Tarjeta de
  credito": si se carga su extracto, el cargo se excluye de los gastos; si no,
  se muestra como "Tarjeta (sin detalle)" con aviso.
- Etiquetado automatico: nomina (ingreso), prestamos ("amortizacion"),
  impuestos, seguros, comisiones y recibos SEPA como gastos fijos.
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Optional

import pandas as pd

from db import Account, PendingTx
from importers.common import normalize_text, parse_amount_es, parse_date_es

SHEET_NAME = "Informe BBVA"

# Mapeo canonico: nombre interno -> posibles cabeceras (normalizadas).
EXPECTED_COLUMNS: dict[str, tuple[str, ...]] = {
    "fecha_valor": ("FECHA VALOR",),
    "fecha": ("FECHA",),
    "concepto": ("CONCEPTO",),
    "movimiento": ("MOVIMIENTO",),
    "importe": ("IMPORTE",),
    "divisa": ("DIVISA",),
    "disponible": ("DISPONIBLE",),
    "observaciones": ("OBSERVACIONES",),
}

CARD_CHARGE_CONCEPT = "RECIBO TARJETA CREDITO"


class BBVAImportError(Exception):
    """Error claro al importar un fichero BBVA."""


def _load_sheet(path: Path, sheet: Optional[str] = None) -> pd.DataFrame:
    """Lee la hoja cruda (sin cabecera) como texto."""
    sheet_name = sheet or SHEET_NAME
    try:
        raw = pd.read_excel(
            path, sheet_name=sheet_name, header=None, dtype=str, engine="openpyxl"
        )
    except ValueError as exc:
        # La hoja indicada no existe: probar con la primera hoja.
        try:
            raw = pd.read_excel(path, sheet_name=0, header=None, dtype=str, engine="openpyxl")
        except Exception:
            raise BBVAImportError(f"No se pudo leer la hoja '{sheet_name}': {exc}") from exc
    except Exception as exc:  # fichero corrupto, formato no soportado...
        raise BBVAImportError(f"No se pudo abrir el Excel: {exc}") from exc
    if raw.empty:
        raise BBVAImportError("El Excel esta vacio.")
    return raw


def _find_header_row(raw: pd.DataFrame) -> int:
    """Busca la fila de cabecera: la que contiene 'Fecha valor'."""
    target = normalize_text("Fecha valor")
    for idx, row in raw.iterrows():
        cells = [normalize_text(c) for c in row.tolist()]
        if target in cells:
            return int(idx)
    raise BBVAImportError(
        "No se encontro la cabecera: ninguna fila contiene 'Fecha valor'. "
        "Comprueba que el fichero es un informe de movimientos de BBVA."
    )


def _build_columns(raw: pd.DataFrame, header_row: int, mapping: dict[str, str]) -> list[str]:
    """Construye los nombres de columna de la cabecera, resolviendo el
    duplicado de 'Divisa' (la segunda pasa a 'Divisa_saldo') y aplicando el
    mapeo personalizado de la cuenta si existe."""
    header = [normalize_text(c) for c in raw.iloc[header_row].tolist()]
    seen: dict[str, int] = {}
    resolved: list[str] = []
    for col in header:
        if not col:
            col = f"COL_{len(resolved)}"
        if col in seen:
            seen[col] += 1
            col = f"{col}_{seen[col]}"
        else:
            seen[col] = 0
        resolved.append(col)

    # Duplicado conocido: segunda 'DIVISA' -> 'DIVISA_SALDO'. El bucle anterior
    # la habria renombrado a 'DIVISA_1'.
    if "DIVISA_1" in resolved:
        resolved[resolved.index("DIVISA_1")] = "DIVISA_SALDO"

    # Mapeo personalizado de la cuenta: {"FECHA": "Mi columna de fecha", ...}
    for canonical, custom in (mapping or {}).items():
        if custom and custom in resolved:
            resolved[resolved.index(custom)] = canonical
    return resolved


def _cell(row: pd.Series, columns: list[str], name: str) -> Any:
    """Devuelve el valor crudo de una columna (o None si no existe)."""
    if name not in columns:
        return None
    idx = columns.index(name)
    if idx >= len(row):
        return None
    value = row.iloc[idx]
    if isinstance(value, float) and math.isnan(value):
        return None
    return value


def parse_bbva(
    path: str | Path,
    account: Account,
    sheet: Optional[str] = None,
) -> tuple[list[PendingTx], dict[str, Any], list[str]]:
    """Parsea un Excel BBVA.

    Devuelve ``(movimientos, metadatos, avisos)``. Los movimientos se devuelven
    en orden cronologico ascendente. Levanta ``BBVAImportError`` con un mensaje
    claro si el formato no es reconocible.
    """
    path = Path(path)
    raw = _load_sheet(path, sheet)
    header_row = _find_header_row(raw)
    columns = _build_columns(raw, header_row, account.column_mapping)

    required = ["FECHA", "IMPORTE"]
    missing = [c for c in required if c not in columns]
    if missing:
        raise BBVAImportError(
            "Faltan columnas obligatorias en la cabecera: " + ", ".join(missing)
            + f". Columnas encontradas: {', '.join(columns)}"
        )

    txs: list[PendingTx] = []
    warnings: list[str] = []
    for pos in range(header_row + 1, len(raw)):
        row = raw.iloc[pos]
        fecha = parse_date_es(_cell(row, columns, "FECHA"))
        if fecha is None:
            # Fila vacia o de totales: se ignora en silencio solo si no hay
            # importe; si hay importe sin fecha, se avisa.
            importe_raw = _cell(row, columns, "IMPORTE")
            if importe_raw is not None and str(importe_raw).strip():
                warnings.append(
                    f"Fila {pos + 1}: tiene importe ({importe_raw}) pero fecha "
                    "ilegible; se ha ignorado."
                )
            continue
        try:
            amount = parse_amount_es(_cell(row, columns, "IMPORTE"))
        except ValueError:
            warnings.append(f"Fila {pos + 1}: importe ilegible, se ha ignorado.")
            continue
        disponible_raw = _cell(row, columns, "DISPONIBLE")
        balance: Optional[float] = None
        if disponible_raw is not None and str(disponible_raw).strip():
            try:
                balance = parse_amount_es(disponible_raw)
            except ValueError:
                warnings.append(f"Fila {pos + 1}: saldo 'Disponible' ilegible.")

        concept = str(_cell(row, columns, "CONCEPTO") or "").strip()
        movement = str(_cell(row, columns, "MOVIMIENTO") or "").strip()
        observ = str(_cell(row, columns, "OBSERVACIONES") or "").strip()
        value_date = parse_date_es(_cell(row, columns, "FECHA VALOR"))
        # La divisa de la segunda columna, si existe, va con el saldo.
        divisa_saldo = str(_cell(row, columns, "DIVISA_SALDO") or "").strip()

        detail = " | ".join(part for part in (movement, observ) if part)
        tx = PendingTx(
            date=fecha,
            value_date=value_date,
            concept=concept,
            detail=detail,
            amount=amount,
            balance=balance,
            is_card_charge=normalize_text(concept).startswith(CARD_CHARGE_CONCEPT),
        )
        tx.concept = concept
        tx.detail = detail
        txs.append(tx)
        if divisa_saldo and normalize_text(divisa_saldo) not in ("EUR", "EURO", "EUROS"):
            warnings.append(f"Fila {pos + 1}: divisa inesperada '{divisa_saldo}'.")

    if not txs:
        raise BBVAImportError("No se encontro ningun movimiento bajo la cabecera.")

    # Los ficheros BBVA vienen del mas reciente al mas antiguo: ordenar.
    txs.sort(key=lambda t: (t.date, t.occurrence))

    meta: dict[str, Any] = {
        "banco": "BBVA",
        "hoja": sheet or SHEET_NAME,
        "filas_leidas": len(txs),
        "columnas": columns,
        "rango_fechas": (txs[0].date, txs[-1].date),
    }
    return txs, meta, warnings


def is_card_charge(concept: str) -> bool:
    """True si el concepto es un 'Recibo tarjeta credito'."""
    return normalize_text(concept).startswith(CARD_CHARGE_CONCEPT)

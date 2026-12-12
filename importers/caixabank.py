"""Importador del formato CaixaBank (CSV separador ';', UTF-8 con BOM).

Reglas del formato:
- Metadatos variables al inicio (Titular, IBAN, Periodo, Saldo disponible);
  con dos titulares el nombre ocupa dos lineas.
- La cabecera de datos es la linea exacta ``Concepto;Fecha;Importe;Saldo``.
- Se descartan las lineas vacias ';;;' finales.
- La cuenta se identifica por el IBAN del metadato (los nombres de fichero son
  genericos). Si el IBAN no existe, la interfaz pide nombre y tipo; mas de un
  titular sugiere cuenta comun.
- Importe con punto decimal (-79.53); Saldo en formato espanol con sufijo
  ('14.998,15EUR'). Fecha dd/mm/aaaa; no hay fecha valor.
- El campo 'Concepto' mezcla comercio y tipo de operacion: se quitan los
  numeros de comercio (DIA 16165 -> DIA) y el texto libre del usuario se
  guarda como etiqueta.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Optional

from db import PendingTx
from importers.common import (
    normalize_text,
    parse_amount_es,
    parse_balance_with_suffix,
    parse_date_es,
)

HEADER_LINE = ["CONCEPTO", "FECHA", "IMPORTE", "SALDO"]
IBAN_RE = re.compile(r"\b[A-Z]{2}\d{2}[A-Z0-9]{11,23}\b")

# Tipos de operacion conocidos: se separan del nombre del comercio.
OPERATION_TYPES = [
    "TRASPASO PROPIO",
    "TRASPASOS PROPIOS",
    "TRANSF. A SU FAVOR",
    "TRANSFERENCIAS RECIBIDAS",
    "PAGO TRANSFERENCIAS",
    "PAGO CON TARJETA",
    "BIZUM ENVIADO",
    "BIZUM RECIBIDO",
    "REINT.CAJERO",
    "DEVOLUCION COMPRA",
    "PAGO NOMINA",
    "PAG NOMINAS",
    "RECIBO DOMICILIADO",
    "COMISIONES",
    "EXTRACTO",
]


class CaixaBankImportError(Exception):
    """Error claro al importar un fichero CaixaBank."""


def _read_lines(path: Path) -> list[str]:
    try:
        # utf-8-sig elimina el BOM si existe; latin-1 como reserva habitual
        # de las exportaciones bancarias espanolas.
        try:
            text = path.read_text(encoding="utf-8-sig")
        except UnicodeDecodeError:
            text = path.read_text(encoding="latin-1")
    except OSError as exc:
        raise CaixaBankImportError(f"No se pudo abrir el CSV: {exc}") from exc
    return text.splitlines()


def _split(line: str) -> list[str]:
    return [c.strip() for c in line.split(";")]


def _find_header_index(lines: list[str]) -> int:
    for i, line in enumerate(lines):
        if [c.upper() for c in _split(line)[:4]] == HEADER_LINE:
            return i
    raise CaixaBankImportError(
        "No se encontro la cabecera de datos 'Concepto;Fecha;Importe;Saldo'. "
        "Comprueba que el fichero es un extracto CSV de CaixaBank."
    )


def _parse_metadata(lines: list[str], header_index: int) -> dict[str, Any]:
    """Extrae Titular (posiblemente en dos lineas), IBAN, Periodo y Saldo
    disponible de las lineas previas a la cabecera."""
    meta: dict[str, Any] = {
        "titulares": [],
        "iban": None,
        "periodo": None,
        "saldo_disponible": None,
    }
    holder_pending = False
    for line in lines[:header_index]:
        if not line.strip():
            holder_pending = False
            continue
        if holder_pending and ";" not in line:
            # Con dos titulares el segundo nombre ocupa su propia linea
            # (linea sin etiqueta, solo el nombre).
            meta["titulares"].append(line.strip())
            holder_pending = False
            continue
        holder_pending = False
        parts = _split(line)
        label = parts[0].strip().lower()
        value = parts[1].strip() if len(parts) > 1 else ""
        if label.startswith("titular"):
            if value:
                meta["titulares"].append(value)
            holder_pending = True
            continue
        m = IBAN_RE.search(line.upper().replace(" ", ""))
        if m and not meta["iban"]:
            meta["iban"] = m.group(0)
        elif label.startswith("periodo") and value:
            meta["periodo"] = value
        elif "saldo" in label and value:
            try:
                meta["saldo_disponible"] = parse_balance_with_suffix(value)
            except ValueError:
                meta["saldo_disponible"] = None
    return meta


_MERCHANT_NUM_RE = re.compile(r"\s+\d{3,}(?=\s|$)")  # 'DIA 16165' -> 'DIA'
_TRAILING_CODE_RE = re.compile(r"\s+\d{4,}$")  # codigos al final


def clean_concept(concept: str) -> tuple[str, Optional[str]]:
    """Separa el 'Concepto' de CaixaBank en tipo de operacion y comercio
    limpio. Devuelve ``(concepto_limpio, etiqueta)``.

    - Quita numeros de comercio: 'DIA 16165' -> 'DIA'.
    - El texto libre que mete el usuario ('Marzo', 'Gafas') se guarda como
      etiqueta cuando no coincide con un tipo de operacion conocido.
    """
    raw = concept.strip()
    normalized = normalize_text(raw)

    op_type: Optional[str] = None
    for op in OPERATION_TYPES:
        if normalize_text(op) in normalized:
            op_type = op
            break

    # Quita numeros de comercio y codigos al final del texto.
    cleaned = _MERCHANT_NUM_RE.sub("", raw)
    cleaned = _TRAILING_CODE_RE.sub("", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()

    # Texto libre del usuario tras el tipo de operacion (p. ej.
    # 'TRASPASO PROPIO Marzo' -> etiqueta 'Marzo').
    label: Optional[str] = None
    if op_type:
        remainder = normalize_text(raw).replace(normalize_text(op_type), " ", 1).strip(" .-")
        if remainder:
            label = remainder.title()
    return (op_type or cleaned), label


def parse_caixabank(path: str | Path) -> tuple[list[PendingTx], dict[str, Any], list[str]]:
    """Parsea un CSV de CaixaBank.

    Devuelve ``(movimientos, metadatos, avisos)`` con los movimientos en orden
    cronologico ascendente. La cuenta se resuelve fuera, por el IBAN de los
    metadatos.
    """
    path = Path(path)
    lines = _read_lines(path)
    header_index = _find_header_index(lines)
    meta = _parse_metadata(lines, header_index)

    txs: list[PendingTx] = []
    warnings: list[str] = []
    for pos in range(header_index + 1, len(lines)):
        parts = _split(lines[pos])
        # Descarta lineas vacias ';;;' finales.
        if not any(parts):
            continue
        if len(parts) < 4:
            warnings.append(f"Linea {pos + 1}: incompleta, se ha ignorado.")
            continue
        concept_raw, fecha_raw, importe_raw, saldo_raw = parts[:4]
        fecha = parse_date_es(fecha_raw)
        if fecha is None:
            if importe_raw:
                warnings.append(
                    f"Linea {pos + 1}: importe '{importe_raw}' con fecha ilegible, "
                    "se ha ignorado."
                )
            continue
        try:
            # Importe CaixaBank: punto decimal (-79.53).
            amount = parse_amount_es(importe_raw)
        except ValueError:
            warnings.append(f"Linea {pos + 1}: importe ilegible, se ha ignorado.")
            continue
        balance: Optional[float] = None
        try:
            # Saldo en formato espanol con sufijo: '14.998,15EUR'.
            balance = parse_balance_with_suffix(saldo_raw)
        except ValueError:
            warnings.append(f"Linea {pos + 1}: saldo ilegible ('{saldo_raw}').")

        concept_clean, label = clean_concept(concept_raw)
        detail = label or ""
        tx = PendingTx(
            date=fecha,
            concept=concept_clean,
            detail=detail,
            amount=amount,
            balance=balance,
        )
        # Guarda el concepto original para trazabilidad en 'detail' adicional.
        if label:
            tx.detail = f"{label}"
        txs.append(tx)

    if not txs:
        raise CaixaBankImportError("No se encontro ningun movimiento bajo la cabecera.")

    txs.sort(key=lambda t: (t.date, t.occurrence))
    meta["banco"] = "CaixaBank"
    meta["filas_leidas"] = len(txs)
    meta["rango_fechas"] = (txs[0].date, txs[-1].date)
    if not meta["iban"]:
        warnings.append(
            "No se encontro IBAN en los metadatos: no se puede identificar la "
            "cuenta automaticamente."
        )
    return txs, meta, warnings

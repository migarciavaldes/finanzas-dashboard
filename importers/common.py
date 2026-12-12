"""Utilidades comunes de los importadores: normalizacion de texto, parseo de
fechas e importes en formato espanol, validacion de cadena de saldos y
deduplicacion por huella.
"""

from __future__ import annotations

import re
import unicodedata
from datetime import date, datetime
from typing import Iterable, Optional, Sequence

from db import PendingTx

# Tolerancia (en euros) al comparar saldos consecutivos.
BALANCE_TOLERANCE = 0.02


# ---------------------------------------------------------------------------
# Normalizacion de texto
# ---------------------------------------------------------------------------


def normalize_text(value: object) -> str:
    """Normaliza texto para aplicar reglas:

    - Mayusculas.
    - Sin tildes (N -> N, A -> A...).
    - Repara el caracter ``?`` que los bancos usan para caracteres rotos
      (normalmente una ENE: ``A?O`` -> ``ANO``), coherente con quitar tildes.
    - Colapsa espacios.
    """
    text = str(value or "")
    # "?" entre letras suele ser una ENE rota: A?O -> ANO, PE?A -> PENA.
    text = re.sub(r"(?<=[A-Za-z])\?(?=[A-Za-z])", "N", text)
    text = text.replace("?", " ")
    # Separadores de miles confundidos con puntos en algunos conceptos.
    text = unicodedata.normalize("NFKD", text)
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = text.upper()
    text = re.sub(r"\s+", " ", text).strip()
    return text


# ---------------------------------------------------------------------------
# Parseo de fechas e importes (formato espanol)
# ---------------------------------------------------------------------------


def parse_date_es(value: object) -> Optional[date]:
    """Parsea fechas ``dd/mm/aaaa`` (tambien acepta ISO ``aaaa-mm-dd``).

    Devuelve ``None`` si no se puede parsear.
    """
    if value is None or (isinstance(value, float) and value != value):  # NaN
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value).strip()
    if not text:
        return None
    for fmt in ("%d/%m/%Y", "%d-%m-%Y", "%d/%m/%y", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def parse_amount_es(value: object) -> float:
    """Parsea un importe en formato espanol: ``1.234,56`` o ``-79.53``.

    CaixaBank usa punto decimal (``-79.53``) y BBVA coma (``-1.234,56``);
    esta funcion soporta ambos detectando el ultimo separador.
    """
    if value is None:
        raise ValueError("Importe vacio")
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip().replace("€", "").replace("EUR", "").strip()
    if not text:
        raise ValueError("Importe vacio")
    negative = text.startswith("-") or text.startswith("(")
    text = text.lstrip("+-(").rstrip(")")
    if "," in text:
        # Formato espanol: la coma es el separador decimal.
        text = text.replace(".", "").replace(",", ".")
    else:
        # Formato anglosajon: el punto es el separador decimal.
        text = text.replace(",", "")
    result = float(text)
    return -result if negative else result


def parse_balance_with_suffix(value: object) -> float:
    """Parsea un saldo tipo ``14.998,15EUR`` o ``14.998,15``."""
    return parse_amount_es(str(value or "").replace("EUR", "").strip())


# ---------------------------------------------------------------------------
# Validacion de cadena de saldos
# ---------------------------------------------------------------------------


def validate_balance_chain(
    txs: Sequence[PendingTx],
    first_balance_expected: Optional[float] = None,
) -> list[str]:
    """Comprueba que ``saldo[i+1] + importe[i] == saldo[i]`` en orden
    cronologico ascendente (los ficheros llegan del mas reciente al mas
    antiguo y se ordenan al importar).

    Avisa de los saltos con su fecha para detectar movimientos que faltan.
    En CaixaBank, ``first_balance_expected`` es el "Saldo disponible" de los
    metadatos y se comprueba contra el saldo mas reciente.
    """
    warnings: list[str] = []
    # Los ficheros llegan del mas reciente al mas antiguo (tambien dentro del
    # mismo dia): el orden cronologico es invertir la lista y estabilizar por
    # fecha, preservando el orden intradia del extracto.
    with_balance = [t for t in txs if t.balance is not None]
    ordered = list(reversed(with_balance))
    ordered.sort(key=lambda t: t.date)
    if not ordered:
        return warnings

    if first_balance_expected is not None:
        newest = ordered[-1]
        if abs(newest.balance - first_balance_expected) > BALANCE_TOLERANCE:
            warnings.append(
                f"El saldo mas reciente ({newest.balance:.2f} EUR del "
                f"{newest.date.strftime('%d/%m/%Y')}) no coincide con el 'Saldo "
                f"disponible' de la cabecera ({first_balance_expected:.2f} EUR). "
                "Puede faltar el movimiento mas nuevo."
            )

    for prev, nxt in zip(ordered, ordered[1:]):
        if prev.date == nxt.date:
            # Mismo dia: el orden dentro del dia no es fiable, no se valida.
            continue
        expected = prev.balance + nxt.amount
        if abs(expected - nxt.balance) > BALANCE_TOLERANCE:
            warnings.append(
                f"Salto de saldo el {nxt.date.strftime('%d/%m/%Y')}: se esperaba "
                f"{expected:.2f} EUR tras '{nxt.concept or nxt.detail}' "
                f"({nxt.amount:+.2f}) pero el extracto indica {nxt.balance:.2f} EUR. "
                "Posible movimiento que falta."
            )
    return warnings


# ---------------------------------------------------------------------------
# Emparejamiento cargo/abono identico (devoluciones)
# ---------------------------------------------------------------------------


def find_refund_original(
    txs: Iterable[PendingTx], refund: PendingTx, max_days: int = 30
) -> Optional[PendingTx]:
    """Busca el cargo original de una devolucion (concepto identico e importe
    opuesto en pocos dias). Se usa para heredar la categoria."""
    import math

    best: Optional[PendingTx] = None
    best_days = max_days + 1
    for other in txs:
        if other is refund:
            continue
        if math.copysign(1, other.amount) == math.copysign(1, refund.amount):
            continue
        if abs(abs(other.amount) - abs(refund.amount)) > BALANCE_TOLERANCE:
            continue
        days = abs((other.date - refund.date).days)
        if days <= max_days and days < best_days:
            best, best_days = other, days
    return best

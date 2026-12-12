"""Deteccion de traspasos internos entre cuentas propias.

Dos mecanismos complementarios:

1. Por etiqueta: las transferencias de BBVA cuyo 'Movimiento' encaje con una
   etiqueta configurada por el usuario, y conceptos genericos como
   'TRASPASO PROPIO', 'TRASPASOS PROPIOS' o 'TRANSF. A SU FAVOR'. Las
   etiquetas son editables (sin datos personales en el codigo) y cada
   decision (traspaso interno / gasto real) se recuerda.
2. Por emparejamiento entre cuentas: una salida y una entrada de importe
   opuesto en cuentas propias con <= 3 dias de diferencia, SIN depender del
   texto del concepto (los bancos usan conceptos distintos y hay 1-2 dias de
   desfase). Los pares claros se marcan solos; los dudosos van a una pantalla
   de confirmacion y la decision se recuerda.

Los traspasos se excluyen de ingresos y gastos pero se mantienen en el saldo
de cada cuenta.
"""

from __future__ import annotations

from datetime import date
from typing import Iterable, Optional

from db import (
    get_conn,
    list_pair_decisions,
    list_transfer_labels,
    save_pair_decision,
    update_transaction,
)

# Tolerancia para considerar dos importes opuestos.
AMOUNT_TOLERANCE = 0.02
# Dias maximos entre la salida y la entrada.
PAIR_DAYS_WINDOW = 3


# ---------------------------------------------------------------------------
# Etiquetas
# ---------------------------------------------------------------------------


def label_matches(concept: str, detail: str, label: str, field: str) -> bool:
    """Comprueba si una etiqueta aparece en los campos que toca."""
    from importers.common import normalize_text

    concept_n, detail_n, label_n = normalize_text(concept), normalize_text(detail), normalize_text(label)
    if not label_n:
        return False
    if field in ("all", "concepto") and label_n in concept_n:
        return True
    if field in ("all", "movimiento", "detalle") and label_n in detail_n:
        return True
    return False


def detect_label_based(
    txs: Iterable[dict], labels: Optional[Iterable[dict]] = None
) -> list[dict]:
    """Marca ``is_internal`` en los movimientos (dicts de la BD) que encajan
    con etiquetas de traspaso interno. Devuelve los ids modificados."""
    if labels is None:
        labels = list_transfer_labels()
    internal_labels = [l for l in labels if (l.get("treatment") or "interno") == "interno"]
    changed: list[dict] = []
    for tx in txs:
        if tx.get("is_paired"):
            continue
        is_internal = any(
            label_matches(tx.get("concept", ""), tx.get("detail", ""), l["label"], l.get("field", "all"))
            for l in internal_labels
        )
        if is_internal != bool(tx.get("is_internal")):
            update_transaction(tx["id"], is_internal=is_internal)
            tx["is_internal"] = is_internal
            changed.append(tx)
    return changed


# ---------------------------------------------------------------------------
# Emparejamiento entre cuentas
# ---------------------------------------------------------------------------


def _opposite(a: float, b: float) -> bool:
    return abs(a + b) <= AMOUNT_TOLERANCE and abs(a) > AMOUNT_TOLERANCE


def find_pair_candidates(
    txs: Iterable[dict],
    own_account_ids: Optional[set[int]] = None,
    days_window: int = PAIR_DAYS_WINDOW,
) -> tuple[list[tuple[dict, dict]], list[list[tuple[dict, dict]]]]:
    """Busca parejas salida/entrada entre cuentas propias.

    Devuelve ``(pares_claros, ambiguos)``:

    - ``pares_claros``: lista de ``(salida, entrada)`` con un unico candidato.
    - ``ambiguos``: lista de listas; cada elemento son las parejas posibles de
      una misma salida (o entrada) con varios candidatos: pantalla de
      confirmacion.

    Ignora los movimientos ya marcados como traspaso interno o ya emparejados,
    y respeta las decisiones recordadas ('not_pair' descarta la pareja).
    """
    all_txs = [dict(t) for t in txs]
    if own_account_ids is None:
        own_account_ids = {t["account_id"] for t in all_txs}

    decisions = {
        (d["tx_out_id"], d["tx_in_id"]): d["decision"] for d in list_pair_decisions()
    }

    candidates = [
        t for t in all_txs
        if not t.get("is_internal")
        and not t.get("is_paired")
        and t["account_id"] in own_account_ids
        and abs(t["amount"]) > AMOUNT_TOLERANCE
    ]

    outs = sorted(
        (t for t in candidates if t["amount"] < 0), key=lambda t: (t["date"], t["id"])
    )
    ins = [t for t in candidates if t["amount"] > 0]

    used_out: set[int] = set()
    used_in: set[int] = set()
    clear: list[tuple[dict, dict]] = []
    ambiguous: list[list[tuple[dict, dict]]] = []

    for out in outs:
        if out["id"] in used_out:
            continue
        matches: list[tuple[dict, dict, int]] = []
        for inn in ins:
            if inn["id"] in used_in or inn["account_id"] == out["account_id"]:
                continue
            if not _opposite(out["amount"], inn["amount"]):
                continue
            delta = abs((date.fromisoformat(inn["date"]) - date.fromisoformat(out["date"])).days)
            if delta <= days_window:
                matches.append((out, inn, delta))
        if not matches:
            continue
        matches.sort(key=lambda m: (m[2], m[1]["id"]))
        decisions_for = [(m[0], m[1]) for m in matches]
        decided_pair = [
            (o, i) for o, i in decisions_for if decisions.get((o["id"], i["id"])) == "pair"
        ]
        decided_not = {
            (o["id"], i["id"])
            for o, i in decisions_for
            if decisions.get((o["id"], i["id"])) == "not_pair"
        }
        pending = [
            (o, i) for o, i in decisions_for if (o["id"], i["id"]) not in decided_not
        ]
        if decided_pair:
            best_out, best_in = decided_pair[0]
            clear.append((best_out, best_in))
            used_out.add(best_out["id"])
            used_in.add(best_in["id"])
            continue
        if len(pending) == 1:
            best_out, best_in = pending[0]
            clear.append((best_out, best_in))
            used_out.add(best_out["id"])
            used_in.add(best_in["id"])
            continue
        if pending:
            ambiguous.append([(o, i) for o, i in pending])
    return clear, ambiguous


def apply_pairs(pairs: Iterable[tuple[dict, dict]]) -> int:
    """Marca los movimientos de cada pareja como traspaso emparejado y guarda
    la decision. Devuelve el numero de parejas aplicadas."""
    count = 0
    for out, inn in pairs:
        update_transaction(out["id"], is_paired=True)
        update_transaction(inn["id"], is_paired=True)
        save_pair_decision(out["id"], inn["id"], "pair")
        count += 1
    return count


def reject_pairs(pairs: Iterable[tuple[dict, dict]]) -> None:
    """Recuerda que el usuario rechazo estas parejas (no se volveran a proponer)."""
    for out, inn in pairs:
        save_pair_decision(out["id"], inn["id"], "not_pair")


def unpair(tx_ids: Iterable[int]) -> None:
    """Desmarca traspasos emparejados (decision revertible desde la interfaz)."""
    ids = list(tx_ids)
    if not ids:
        return
    conn = get_conn()
    try:
        marks = ",".join("?" * len(ids))
        conn.execute(f"UPDATE transactions SET is_paired = 0 WHERE id IN ({marks})", ids)
        conn.execute(f"DELETE FROM pair_decisions WHERE tx_out_id IN ({marks}) OR tx_in_id IN ({marks})", ids + ids)
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Resumen
# ---------------------------------------------------------------------------


def transfers_month_total(txs: Iterable[dict]) -> float:
    """Total traspasado en el periodo (suma de salidas internas, en positivo)."""
    total = 0.0
    seen: set[tuple[int, int]] = set()
    for tx in txs:
        if not (tx.get("is_internal") or tx.get("is_paired")):
            continue
        if tx["amount"] >= 0:
            continue
        # Evita contar doble cuando ambos lados del par estan en la lista.
        key = (tx.get("account_id", 0), tx["id"])
        if key in seen:
            continue
        total += abs(tx["amount"])
    return total

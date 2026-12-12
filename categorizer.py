"""Categorizacion automatica de movimientos mediante reglas editables.

- Cada regla busca una palabra clave sobre los campos de texto (concepto,
  detalle o ambos) del movimiento NORMALIZADO (mayusculas, sin tildes).
- Las categorias y subcategorias son personalizables; cada categoria se marca
  como gasto fijo o variable.
- Los movimientos sin categoria van a una cola en la interfaz; la regla que el
  usuario elige alli se guarda para el futuro.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Optional

from db import PendingTx, list_rules
from importers.common import find_refund_original, normalize_text


@dataclass(frozen=True)
class RuleMatch:
    category: str
    subcategory: Optional[str]
    is_fixed: Optional[int]
    keyword: str


def apply_rules(concept: str, detail: str, rules: Optional[Iterable[dict]] = None) -> Optional[RuleMatch]:
    """Devuelve la primera regla que encaja (por prioridad) o ``None``.

    Las reglas se buscan en ambos campos de texto salvo que la regla limite el
    campo ('concepto' o 'detalle').
    """
    if rules is None:
        rules = list_rules()
    concept_n = normalize_text(concept)
    detail_n = normalize_text(detail)
    for rule in sorted(rules, key=lambda r: (r.get("priority", 100), r.get("id", 0))):
        keyword = normalize_text(rule["keyword"])
        if not keyword:
            continue
        field_ = (rule.get("field") or "all").lower()
        haystacks = []
        if field_ in ("all", "concepto"):
            haystacks.append(concept_n)
        if field_ in ("all", "detalle"):
            haystacks.append(detail_n)
        if any(keyword in h for h in haystacks if h):
            return RuleMatch(
                category=rule["category"],
                subcategory=rule.get("subcategory"),
                is_fixed=rule.get("is_fixed"),
                keyword=keyword,
            )
    return None


def categorize_pending(txs: list[PendingTx], rules: Optional[Iterable[dict]] = None) -> None:
    """Asigna categoria a los movimientos pendientes segun las reglas.

    Modifica ``txs`` in situ. Los movimientos sin regla se dejan sin categoria
    para que aparezcan en la cola de clasificacion.
    """
    if rules is None:
        rules = list_rules()
    for tx in txs:
        match = apply_rules(tx.concept, tx.detail, rules)
        if match:
            tx.category = match.category
            tx.subcategory = match.subcategory
            tx.is_fixed = match.is_fixed


def postprocess_caixabank_returns(txs: list[PendingTx]) -> None:
    """Devoluciones de CaixaBank ('DEVOLUCION COMPRA' o un cargo y su abono
    identico): heredan la categoria del cargo original, de forma que restan del
    gasto de su categoria."""
    for tx in txs:
        if tx.category is not None or tx.amount <= 0:
            continue
        normalized = normalize_text(tx.concept)
        if "DEVOLUCION" not in normalized:
            continue
        original = find_refund_original(txs, tx)
        if original and original.category:
            tx.category = original.category
            tx.subcategory = original.subcategory
            tx.is_fixed = original.is_fixed


def recategorize_uncategorized() -> int:
    """Reintenta categorizar movimientos ya guardados sin categoria (p. ej.
    tras anadir reglas nuevas). Devuelve el numero de movimientos actualizados."""
    from db import get_conn, query_transactions, update_transaction

    rules = list_rules()
    updated = 0
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, concept, detail FROM transactions WHERE category IS NULL"
        ).fetchall()
    finally:
        conn.close()
    for row in rows:
        match = apply_rules(row["concept"], row["detail"], rules)
        if match:
            update_transaction(
                row["id"],
                category=match.category,
                subcategory=match.subcategory,
                is_fixed=match.is_fixed,
            )
            updated += 1
    return updated


def ensure_card_charges_flagged(txs: list[PendingTx]) -> None:
    """Marca los 'Recibo tarjeta credito' de BBVA (ya lo hace el importador,
    util si se reconstruyen los PendingTx desde otro sitio)."""
    from importers.bbva import CARD_CHARGE_CONCEPT

    for tx in txs:
        if normalize_text(tx.concept).startswith(CARD_CHARGE_CONCEPT):
            tx.is_card_charge = True

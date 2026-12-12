"""Capa de base de datos (SQLite) para la aplicacion de finanzas del hogar.

Todo se guarda en local (fichero SQLite en ``data/``), sin enviar datos a
servicios externos. Este modulo expone:

- ``get_conn``: conexion con la BD (crea directorios y esquema si hace falta).
- ``init_db``: crea tablas y datos semilla (categorias y reglas iniciales).
- Funciones de alto nivel para cuentas, movimientos (con deduplicacion por
  huella), reglas de categorizacion, categorias, presupuestos, etiquetas de
  traspasos y decisiones de emparejamiento.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from typing import Any, Iterable, Optional

# ---------------------------------------------------------------------------
# Rutas y conexion
# ---------------------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = Path(os.environ.get("FINANZAS_DB", BASE_DIR / "data" / "finanzas_hogar.db"))
BACKUP_DIR = Path(os.environ.get("FINANZAS_BACKUPS", BASE_DIR / "backups"))


def get_conn() -> sqlite3.Connection:
    """Devuelve una conexion SQLite con acceso por nombre de columna."""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


SCHEMA = """
CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    bank TEXT NOT NULL,
    iban TEXT UNIQUE,
    type TEXT NOT NULL DEFAULT 'personal',   -- personal | comun | ahorro | tarjeta
    holders TEXT NOT NULL DEFAULT '',        -- titulares separados por coma
    initial_balance REAL NOT NULL DEFAULT 0,
    column_mapping TEXT NOT NULL DEFAULT '{}',  -- mapeo de columnas para proximas cargas
    is_card_account INTEGER NOT NULL DEFAULT 0, -- 1 = cuenta virtual de tarjeta de credito
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL DEFAULT 'gasto',      -- gasto | ingreso
    is_fixed INTEGER NOT NULL DEFAULT 0      -- 1 = gasto/ingreso fijo, 0 = variable
);

CREATE TABLE IF NOT EXISTS subcategories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    UNIQUE(category_id, name)
);

CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    date TEXT NOT NULL,                      -- fecha del movimiento (YYYY-MM-DD)
    value_date TEXT,                         -- fecha valor (BBVA)
    concept TEXT NOT NULL DEFAULT '',        -- tipo de operacion / concepto del banco
    detail TEXT NOT NULL DEFAULT '',         -- detalle (BBVA "Movimiento", observaciones...)
    amount REAL NOT NULL,                    -- positivo = ingreso, negativo = gasto
    balance REAL,                            -- saldo tras el movimiento
    category TEXT,
    subcategory TEXT,
    is_fixed INTEGER,                        -- fijo/variable resuelto por categoria
    is_internal INTEGER NOT NULL DEFAULT 0,  -- traspaso interno por etiqueta
    is_paired INTEGER NOT NULL DEFAULT 0,    -- emparejado como traspaso entre cuentas
    is_card_charge INTEGER NOT NULL DEFAULT 0,  -- "Recibo tarjeta credito" (BBVA)
    fingerprint TEXT NOT NULL,
    source_file TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(account_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_tx_account_date ON transactions(account_id, date);
CREATE INDEX IF NOT EXISTS idx_tx_category ON transactions(category);

CREATE TABLE IF NOT EXISTS rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    keyword TEXT NOT NULL,                   -- palabra clave (sobre texto normalizado)
    field TEXT NOT NULL DEFAULT 'all',       -- all | concepto | detalle
    category TEXT NOT NULL,
    subcategory TEXT,
    is_fixed INTEGER,                        -- fuerza fijo/variable (opcional)
    kind TEXT NOT NULL DEFAULT 'gasto',      -- gasto | ingreso (orientativo)
    priority INTEGER NOT NULL DEFAULT 100,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS budgets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL UNIQUE,
    monthly_amount REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS transfer_labels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL UNIQUE,              -- texto buscado (normalizado)
    treatment TEXT NOT NULL DEFAULT 'interno'  -- interno | gasto
);

CREATE TABLE IF NOT EXISTS pair_decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tx_out_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    tx_in_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    decision TEXT NOT NULL,                  -- pair | not_pair
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(tx_out_id, tx_in_id)
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def init_db() -> None:
    """Crea el esquema y los datos semilla si la BD esta vacia."""
    conn = get_conn()
    try:
        conn.executescript(SCHEMA)
        _seed_categories(conn)
        _seed_rules(conn)
        _seed_transfer_labels(conn)
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Datos semilla
# ---------------------------------------------------------------------------

# (nombre, tipo, fijo)
DEFAULT_CATEGORIES: list[tuple[str, str, int]] = [
    ("Vivienda", "gasto", 1),
    ("Suministros", "gasto", 1),
    ("Supermercado", "gasto", 0),
    ("Transporte", "gasto", 0),
    ("Salud", "gasto", 0),
    ("Ocio", "gasto", 0),
    ("Restauracion", "gasto", 0),
    ("Suscripciones", "gasto", 1),
    ("Seguros", "gasto", 1),
    ("Impuestos", "gasto", 1),
    ("Prestamos", "gasto", 1),
    ("Comisiones", "gasto", 1),
    ("Educacion", "gasto", 0),
    ("Ropa", "gasto", 0),
    ("Personal domestico", "gasto", 1),
    ("Otros gastos", "gasto", 0),
    ("Tarjeta (sin detalle)", "gasto", 0),
    ("Nomina", "ingreso", 1),
    ("Otros ingresos", "ingreso", 0),
]

# (palabra clave, campo, categoria, tipo, fijo) — reglas iniciales orientativas.
# Las reglas se aplican sobre el texto NORMALIZADO (mayusculas, sin tildes).
DEFAULT_RULES: list[tuple[str, str, str, str, Optional[int]]] = [
    ("ABONO DE NOMINA", "concepto", "Nomina", "ingreso", 1),
    ("PAG NOMINAS", "concepto", "Personal domestico", "gasto", 1),
    ("TGSS.COTIZACION", "all", "Personal domestico", "gasto", 1),
    ("AMORTIZACION", "all", "Prestamos", "gasto", 1),
    ("COMISION", "concepto", "Comisiones", "gasto", 1),
    ("IMPUESTO", "all", "Impuestos", "gasto", 1),
    ("HACIENDA", "all", "Impuestos", "gasto", 1),
    ("SEGURO", "all", "Seguros", "gasto", 1),
    ("ADEUDO DIRECTO SEPA", "concepto", "Otros gastos", "gasto", 1),
    ("RECIBO SEPA", "concepto", "Otros gastos", "gasto", 1),
    ("MERCADONA", "all", "Supermercado", "gasto", 0),
    ("DIA", "all", "Supermercado", "gasto", 0),
    ("CARREFOUR", "all", "Supermercado", "gasto", 0),
    ("LIDL", "all", "Supermercado", "gasto", 0),
    ("ALCAMPO", "all", "Supermercado", "gasto", 0),
    ("CONSUM", "all", "Supermercado", "gasto", 0),
    ("GASOLINERA", "all", "Transporte", "gasto", 0),
    ("REPSOL", "all", "Transporte", "gasto", 0),
    ("CERCANIAS", "all", "Transporte", "gasto", 0),
    ("METRO", "all", "Transporte", "gasto", 0),
    ("FARMACIA", "all", "Salud", "gasto", 0),
    ("NETFLIX", "all", "Suscripciones", "gasto", 1),
    ("SPOTIFY", "all", "Suscripciones", "gasto", 1),
    ("MOVISTAR", "all", "Suministros", "gasto", 1),
    ("VODAFONE", "all", "Suministros", "gasto", 1),
    ("IBERDROLA", "all", "Suministros", "gasto", 1),
    ("ENDESA", "all", "Suministros", "gasto", 1),
    ("Aguas de", "all", "Suministros", "gasto", 1),
    ("ALQUILER", "all", "Vivienda", "gasto", 1),
    ("COMUNIDAD", "all", "Vivienda", "gasto", 1),
    ("COLEGIO", "all", "Educacion", "gasto", 0),
    ("GUARDERIA", "all", "Educacion", "gasto", 0),
    ("ZARA", "all", "Ropa", "gasto", 0),
    ("H&M", "all", "Ropa", "gasto", 0),
    ("MCDONALD", "all", "Restauracion", "gasto", 0),
    ("TELEPIZZA", "all", "Restauracion", "gasto", 0),
    ("GLOVO", "all", "Restauracion", "gasto", 0),
    ("CINE", "all", "Ocio", "gasto", 0),
    ("TRAUMATOLOGO", "all", "Salud", "gasto", 0),
    ("COPIA DE SEGURIDAD", "all", "Otros gastos", "gasto", 0),
]

# Etiquetas de traspasos internos iniciales (label, campo, tratamiento).
# Solo conceptos genericos de los bancos: las etiquetas personales se
# configuran desde la interfaz (Ajustes) y se guardan en la base local.
DEFAULT_TRANSFER_LABELS: list[tuple[str, str, str]] = [
    ("TRASPASO PROPIO", "concepto", "interno"),
    ("TRASPASOS PROPIOS", "concepto", "interno"),
    ("TRANSF. A SU FAVOR", "concepto", "interno"),
]


def _seed_categories(conn: sqlite3.Connection) -> None:
    for name, kind, is_fixed in DEFAULT_CATEGORIES:
        conn.execute(
            "INSERT OR IGNORE INTO categories(name, kind, is_fixed) VALUES (?, ?, ?)",
            (name, kind, is_fixed),
        )


def _seed_rules(conn: sqlite3.Connection) -> None:
    if conn.execute("SELECT COUNT(*) FROM rules").fetchone()[0] > 0:
        return
    for i, (kw, fld, cat, kind, fixed) in enumerate(DEFAULT_RULES):
        conn.execute(
            "INSERT OR IGNORE INTO rules(keyword, field, category, kind, is_fixed, priority)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (kw, fld, cat, kind, fixed, 100 + i),
        )


def _seed_transfer_labels(conn: sqlite3.Connection) -> None:
    for label, _field, treatment in DEFAULT_TRANSFER_LABELS:
        conn.execute(
            "INSERT OR IGNORE INTO transfer_labels(label, treatment) VALUES (?, ?)",
            (label, treatment),
        )


# ---------------------------------------------------------------------------
# Cuentas
# ---------------------------------------------------------------------------


@dataclass
class Account:
    id: int
    name: str
    bank: str
    iban: Optional[str]
    type: str
    holders: str
    initial_balance: float
    column_mapping: dict = field(default_factory=dict)
    is_card_account: bool = False


def _row_to_account(row: sqlite3.Row) -> Account:
    try:
        mapping = json.loads(row["column_mapping"] or "{}")
    except (json.JSONDecodeError, TypeError):
        mapping = {}
    return Account(
        id=row["id"],
        name=row["name"],
        bank=row["bank"],
        iban=row["iban"],
        type=row["type"],
        holders=row["holders"] or "",
        initial_balance=row["initial_balance"],
        column_mapping=mapping,
        is_card_account=bool(row["is_card_account"]),
    )


def list_accounts() -> list[Account]:
    conn = get_conn()
    try:
        rows = conn.execute("SELECT * FROM accounts ORDER BY name").fetchall()
        return [_row_to_account(r) for r in rows]
    finally:
        conn.close()


def get_account_by_iban(iban: str) -> Optional[Account]:
    """Localiza una cuenta por IBAN (normalizado, sin espacios)."""
    iban_clean = (iban or "").replace(" ", "").upper()
    if not iban_clean:
        return None
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM accounts WHERE UPPER(REPLACE(iban, ' ', '')) = ?", (iban_clean,)
        ).fetchone()
        return _row_to_account(row) if row else None
    finally:
        conn.close()


def get_account(account_id: int) -> Optional[Account]:
    conn = get_conn()
    try:
        row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
        return _row_to_account(row) if row else None
    finally:
        conn.close()


def create_account(
    name: str,
    bank: str,
    iban: Optional[str],
    type_: str,
    holders: str,
    initial_balance: float,
    is_card_account: bool = False,
) -> int:
    conn = get_conn()
    try:
        cur = conn.execute(
            "INSERT INTO accounts(name, bank, iban, type, holders, initial_balance,"
            " is_card_account) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (name, bank, iban, type_, holders, initial_balance, int(is_card_account)),
        )
        conn.commit()
        return int(cur.lastrowid)
    finally:
        conn.close()


def update_account(account_id: int, **fields: Any) -> None:
    allowed = {"name", "bank", "iban", "type", "holders", "initial_balance",
               "column_mapping", "is_card_account"}
    sets, vals = [], []
    for key, value in fields.items():
        if key not in allowed:
            continue
        if key == "column_mapping":
            value = json.dumps(value, ensure_ascii=False)
        if key == "is_card_account":
            value = int(bool(value))
        sets.append(f"{key} = ?")
        vals.append(value)
    if not sets:
        return
    conn = get_conn()
    try:
        conn.execute(f"UPDATE accounts SET {', '.join(sets)} WHERE id = ?", (*vals, account_id))
        conn.commit()
    finally:
        conn.close()


def delete_account(account_id: int) -> None:
    conn = get_conn()
    try:
        conn.execute("DELETE FROM accounts WHERE id = ?", (account_id,))
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Movimientos: deduplicacion y guardado
# ---------------------------------------------------------------------------


@dataclass
class PendingTx:
    """Movimiento pendiente de guardar, producido por un importador."""

    date: date
    value_date: Optional[date] = None
    concept: str = ""
    detail: str = ""
    amount: float = 0.0
    balance: Optional[float] = None
    category: Optional[str] = None
    subcategory: Optional[str] = None
    is_fixed: Optional[int] = None
    is_internal: bool = False
    is_card_charge: bool = False
    fingerprint: str = ""
    occurrence: int = 1


def fingerprint_for(
    account_id: int,
    tx_date: date,
    concept: str,
    detail: str,
    amount: float,
    balance: Optional[float],
    occurrence: int,
) -> str:
    """Huella de deduplicacion: cuenta + fecha + concepto (+ detalle) + importe
    + saldo + numero de ocurrencia dentro del fichero.

    Nunca se eliminan movimientos por huella sin el contador: existen
    movimientos identicos legitimos el mismo dia.
    """
    base = "|".join(
        [
            str(account_id),
            tx_date.isoformat(),
            (concept or "").strip().upper(),
            (detail or "").strip().upper(),
            f"{amount:.2f}",
            "" if balance is None else f"{balance:.2f}",
            str(occurrence),
        ]
    )
    return hashlib.sha1(base.encode("utf-8")).hexdigest()


def assign_fingerprints(account_id: int, txs: list[PendingTx]) -> None:
    """Asigna huellas contando ocurrencias de movimientos identicos en el fichero."""
    counts: dict[tuple, int] = {}
    for tx in txs:
        key = (tx.date, tx.concept.strip().upper(), tx.detail.strip().upper(),
               round(tx.amount, 2), None if tx.balance is None else round(tx.balance, 2))
        counts[key] = counts.get(key, 0) + 1
        tx.occurrence = counts[key]
        tx.fingerprint = fingerprint_for(
            account_id, tx.date, tx.concept, tx.detail, tx.amount, tx.balance, tx.occurrence
        )


def existing_fingerprints(account_id: int) -> set[str]:
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT fingerprint FROM transactions WHERE account_id = ?", (account_id,)
        ).fetchall()
        return {r["fingerprint"] for r in rows}
    finally:
        conn.close()


def save_transactions(account_id: int, txs: list[PendingTx], source_file: str) -> tuple[int, int]:
    """Guarda movimientos omitiendo los que ya existen (misma huella).

    Devuelve ``(insertados, omitidos_por_duplicado)``.
    """
    assign_fingerprints(account_id, txs)
    known = existing_fingerprints(account_id)
    conn = get_conn()
    inserted = skipped = 0
    try:
        for tx in txs:
            if tx.fingerprint in known:
                skipped += 1
                continue
            conn.execute(
                "INSERT INTO transactions(account_id, date, value_date, concept, detail,"
                " amount, balance, category, subcategory, is_fixed, is_internal,"
                " is_card_charge, fingerprint, source_file)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    account_id,
                    tx.date.isoformat(),
                    tx.value_date.isoformat() if tx.value_date else None,
                    tx.concept,
                    tx.detail,
                    tx.amount,
                    tx.balance,
                    tx.category,
                    tx.subcategory,
                    tx.is_fixed,
                    int(tx.is_internal),
                    int(tx.is_card_charge),
                    tx.fingerprint,
                    source_file,
                ),
            )
            known.add(tx.fingerprint)
            inserted += 1
        conn.commit()
    finally:
        conn.close()
    return inserted, skipped


# ---------------------------------------------------------------------------
# Consultas de movimientos
# ---------------------------------------------------------------------------


def query_transactions(
    account_ids: Optional[Iterable[int]] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> "list[dict[str, Any]]":
    """Devuelve movimientos como dicts, ordenados por fecha y cuenta."""
    sql = (
        "SELECT t.*, a.name AS account_name, a.bank AS account_bank, a.type AS account_type,"
        " a.holders AS account_holders, a.initial_balance AS account_initial"
        " FROM transactions t JOIN accounts a ON a.id = t.account_id"
    )
    conds, params = [], []
    if account_ids:
        ids = list(account_ids)
        conds.append(f"t.account_id IN ({','.join('?' * len(ids))})")
        params.extend(ids)
    if date_from:
        conds.append("t.date >= ?")
        params.append(date_from.isoformat())
    if date_to:
        conds.append("t.date <= ?")
        params.append(date_to.isoformat())
    if conds:
        sql += " WHERE " + " AND ".join(conds)
    sql += " ORDER BY t.date, t.id"
    conn = get_conn()
    try:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def update_transaction(tx_id: int, **fields: Any) -> None:
    allowed = {"category", "subcategory", "is_fixed", "is_internal", "is_paired"}
    sets, vals = [], []
    for key, value in fields.items():
        if key not in allowed:
            continue
        if key in {"is_fixed", "is_internal", "is_paired"}:
            value = int(bool(value)) if value is not None else None
        sets.append(f"{key} = ?")
        vals.append(value)
    if not sets:
        return
    conn = get_conn()
    try:
        conn.execute(f"UPDATE transactions SET {', '.join(sets)} WHERE id = ?", (*vals, tx_id))
        conn.commit()
    finally:
        conn.close()


def delete_transactions_by_source(account_id: int, source_file: str) -> int:
    """Elimina los movimientos cargados de un fichero (revertir importacion)."""
    conn = get_conn()
    try:
        cur = conn.execute(
            "DELETE FROM transactions WHERE account_id = ? AND source_file = ?",
            (account_id, source_file),
        )
        conn.commit()
        return cur.rowcount
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Categorias, subcategorias, reglas y presupuestos
# ---------------------------------------------------------------------------


def list_categories() -> list[dict[str, Any]]:
    conn = get_conn()
    try:
        return [dict(r) for r in conn.execute("SELECT * FROM categories ORDER BY kind, name")]
    finally:
        conn.close()


def add_category(name: str, kind: str, is_fixed: bool) -> None:
    conn = get_conn()
    try:
        conn.execute(
            "INSERT OR IGNORE INTO categories(name, kind, is_fixed) VALUES (?, ?, ?)",
            (name, kind, int(is_fixed)),
        )
        conn.commit()
    finally:
        conn.close()


def update_category(cat_id: int, name: str, kind: str, is_fixed: bool) -> None:
    conn = get_conn()
    try:
        conn.execute(
            "UPDATE categories SET name = ?, kind = ?, is_fixed = ? WHERE id = ?",
            (name, kind, int(is_fixed), cat_id),
        )
        conn.commit()
    finally:
        conn.close()


def list_subcategories() -> list[dict[str, Any]]:
    conn = get_conn()
    try:
        return [
            dict(r)
            for r in conn.execute(
                "SELECT s.*, c.name AS category_name FROM subcategories s"
                " JOIN categories c ON c.id = s.category_id ORDER BY c.name, s.name"
            )
        ]
    finally:
        conn.close()


def add_subcategory(category_name: str, subcategory: str) -> None:
    conn = get_conn()
    try:
        cat = conn.execute("SELECT id FROM categories WHERE name = ?", (category_name,)).fetchone()
        if cat:
            conn.execute(
                "INSERT OR IGNORE INTO subcategories(category_id, name) VALUES (?, ?)",
                (cat["id"], subcategory),
            )
            conn.commit()
    finally:
        conn.close()


def list_rules() -> list[dict[str, Any]]:
    conn = get_conn()
    try:
        return [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM rules ORDER BY priority, id"
            )
        ]
    finally:
        conn.close()


def add_rule(
    keyword: str,
    category: str,
    field_: str = "all",
    subcategory: Optional[str] = None,
    is_fixed: Optional[bool] = None,
    kind: str = "gasto",
    priority: int = 50,
) -> None:
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO rules(keyword, field, category, subcategory, is_fixed, kind, priority)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (keyword, field_, category, subcategory, is_fixed, kind, priority),
        )
        conn.commit()
    finally:
        conn.close()


def delete_rule(rule_id: int) -> None:
    conn = get_conn()
    try:
        conn.execute("DELETE FROM rules WHERE id = ?", (rule_id,))
        conn.commit()
    finally:
        conn.close()


def list_budgets() -> dict[str, float]:
    conn = get_conn()
    try:
        return {
            r["category"]: r["monthly_amount"]
            for r in conn.execute("SELECT category, monthly_amount FROM budgets")
        }
    finally:
        conn.close()


def set_budget(category: str, monthly_amount: float) -> None:
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO budgets(category, monthly_amount) VALUES (?, ?)"
            " ON CONFLICT(category) DO UPDATE SET monthly_amount = excluded.monthly_amount",
            (category, monthly_amount),
        )
        conn.commit()
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Etiquetas de traspasos y decisiones de emparejamiento
# ---------------------------------------------------------------------------


def list_transfer_labels() -> list[dict[str, Any]]:
    conn = get_conn()
    try:
        return [
            dict(r)
            for r in conn.execute("SELECT * FROM transfer_labels ORDER BY treatment, label")
        ]
    finally:
        conn.close()


def add_transfer_label(label: str, treatment: str) -> None:
    conn = get_conn()
    try:
        conn.execute(
            "INSERT OR IGNORE INTO transfer_labels(label, treatment) VALUES (?, ?)",
            (label.upper(), treatment),
        )
        conn.commit()
    finally:
        conn.close()


def delete_transfer_label(label_id: int) -> None:
    conn = get_conn()
    try:
        conn.execute("DELETE FROM transfer_labels WHERE id = ?", (label_id,))
        conn.commit()
    finally:
        conn.close()


def update_transfer_label(label_id: int, treatment: str) -> None:
    conn = get_conn()
    try:
        conn.execute(
            "UPDATE transfer_labels SET treatment = ? WHERE id = ?", (treatment, label_id)
        )
        conn.commit()
    finally:
        conn.close()


def save_pair_decision(tx_out_id: int, tx_in_id: int, decision: str) -> None:
    """Recuerda la decision del usuario sobre un posible emparejamiento."""
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO pair_decisions(tx_out_id, tx_in_id, decision) VALUES (?, ?, ?)"
            " ON CONFLICT(tx_out_id, tx_in_id) DO UPDATE SET decision = excluded.decision",
            (tx_out_id, tx_in_id, decision),
        )
        conn.commit()
    finally:
        conn.close()


def list_pair_decisions() -> list[dict[str, Any]]:
    conn = get_conn()
    try:
        return [dict(r) for r in conn.execute("SELECT * FROM pair_decisions")]
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Ajustes y copia de seguridad
# ---------------------------------------------------------------------------


def get_setting(key: str, default: Optional[str] = None) -> Optional[str]:
    conn = get_conn()
    try:
        row = conn.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else default
    finally:
        conn.close()


def set_setting(key: str, value: str) -> None:
    conn = get_conn()
    try:
        conn.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?)"
            " ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )
        conn.commit()
    finally:
        conn.close()


def backup_database() -> Path:
    """Copia la base de datos a ``backups/`` con sello de tiempo. Devuelve la ruta."""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    dest = BACKUP_DIR / f"finanzas_hogar_{stamp}.db"
    if not DB_PATH.exists():
        raise FileNotFoundError(f"La base de datos no existe todavia: {DB_PATH}")
    shutil.copy2(DB_PATH, dest)
    return dest

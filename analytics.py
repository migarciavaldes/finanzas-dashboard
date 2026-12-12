"""Analitica financiera: KPIs del mes, series por mes, categorias, evolucion
de saldos, recurrentes, alertas y presupuesto.

Convenciones:
- Todos los calculos de ingresos y gastos EXCLUYEN los traspasos internos
  (por etiqueta y por emparejamiento entre cuentas).
- Los cargos de 'Recibo tarjeta credito' de BBVA se excluyen de los gastos si
  el extracto de la tarjeta esta cargado (para no contar doble); si no, se
  muestran como 'Tarjeta (sin detalle)' con aviso.
- Importe positivo = ingreso, negativo = gasto.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from typing import Optional

import pandas as pd

from db import Account, query_transactions

# ---------------------------------------------------------------------------
# Preparacion de datos
# ---------------------------------------------------------------------------


def load_dataframe(
    account_ids: Optional[list[int]] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
) -> pd.DataFrame:
    """Carga los movimientos en un DataFrame con columnas derivadas:
    ``month`` (YYYY-MM), ``merchant`` (comercio o concepto limpio) y flags."""
    rows = query_transactions(account_ids=account_ids, date_from=date_from, date_to=date_to)
    df = pd.DataFrame(rows)
    if df.empty:
        return pd.DataFrame(
            columns=[
                "id", "account_id", "account_name", "account_type", "date", "month",
                "concept", "detail", "merchant", "amount", "balance", "category",
                "subcategory", "is_fixed", "is_internal", "is_paired", "is_card_charge",
            ]
        )
    df["date"] = pd.to_datetime(df["date"])
    df["month"] = df["date"].dt.strftime("%Y-%m")
    df["merchant"] = df.apply(
        lambda r: (r["detail"] or r["concept"] or "(sin detalle)").strip(), axis=1
    )
    return df


@dataclass
class CardStatus:
    """Estado de los cargos de tarjeta de credito BBVA en el periodo."""

    exclude_charges: bool = False
    card_account_has_data: bool = False
    warnings: list[str] = field(default_factory=list)


def card_charge_status(df: pd.DataFrame, accounts: list[Account]) -> CardStatus:
    """Decide si hay que excluir los 'Recibo tarjeta credito' del gasto.

    Si la cuenta virtual 'Tarjeta de credito' tiene movimientos en el periodo,
    el extracto esta cargado: los cargos se excluyen para no contar doble. Si
    no, se cuentan y se avisa con 'Tarjeta (sin detalle)'.
    """
    card_ids = {a.id for a in accounts if a.is_card_account}
    status = CardStatus()
    if not card_ids or df.empty:
        return status
    card_df = df[df["account_id"].isin(card_ids)]
    if card_df.empty:
        status.warnings.append(
            "Hay cargos de 'Recibo tarjeta credito' contados como gastos: el "
            "extracto de la tarjeta no esta cargado (Tarjeta (sin detalle))."
        )
        return status
    status.card_account_has_data = True
    status.exclude_charges = True
    status.warnings.append(
        "Los 'Recibo tarjeta credito' se han excluido de los gastos porque el "
        "extracto de la tarjeta esta cargado (evita contar doble)."
    )
    return status


def effective_flows(df: pd.DataFrame, accounts: list[Account]) -> pd.DataFrame:
    """DataFrame solo con movimientos que cuentan para ingresos y gastos:
    sin traspasos internos ni emparejados, y aplicando la exclusion de cargos
    de tarjeta segun ``card_charge_status``."""
    if df.empty:
        return df
    status = card_charge_status(df, accounts)
    out = df[(~df["is_internal"].astype(bool)) & (~df["is_paired"].astype(bool))]
    if status.exclude_charges:
        out = out[~out["is_card_charge"].astype(bool)]
    return out.copy()


# ---------------------------------------------------------------------------
# KPIs del mes
# ---------------------------------------------------------------------------


@dataclass
class MonthKPIs:
    month: str
    ingresos: float = 0.0
    gastos: float = 0.0
    ahorro_neto: float = 0.0
    tasa_ahorro: float = 0.0
    liquidez: float = 0.0
    meses_colchon: float = 0.0
    traspasos_mes: float = 0.0
    prev_ingresos: float = 0.0
    prev_gastos: float = 0.0
    prev_ahorro_neto: float = 0.0
    prev_tasa_ahorro: float = 0.0
    prev_liquidez: float = 0.0
    prev_meses_colchon: float = 0.0
    avisos: list[str] = field(default_factory=list)


def _liquidity_at(df: pd.DataFrame, accounts: list[Account], end_dt: pd.Timestamp) -> float:
    """Liquidez total a final del periodo: ultimo saldo conocido de cada cuenta
    (o el saldo inicial si la cuenta no tiene movimientos aun)."""
    total = 0.0
    for account in accounts:
        subset = df[(df["account_id"] == account.id) & (df["date"] <= end_dt)]
        subset = subset[subset["balance"].notna()]
        if not subset.empty:
            latest = subset.sort_values("date").iloc[-1]
            total += float(latest["balance"])
        else:
            total += float(account.initial_balance)
    return total


def _avg_expense_last_months(flows: pd.DataFrame, end_month: str, months: int = 6) -> float:
    """Gasto mensual medio de los ultimos ``months`` meses (excluido el mes
    final). Solo meses con datos."""
    if flows.empty:
        return 0.0
    expenses = flows[flows["amount"] < 0].copy()
    if expenses.empty:
        return 0.0
    month_dt = pd.Period(end_month, freq="M")
    expenses["period"] = expenses["date"].dt.to_period("M")
    window = expenses[
        (expenses["period"] < month_dt)
        & (expenses["period"] >= month_dt - months)
    ]
    monthly = window.groupby("period")["amount"].sum().abs()
    return float(monthly.mean()) if not monthly.empty else 0.0


def month_kpis(
    df_all: pd.DataFrame,
    accounts: list[Account],
    month: str,
    previous_month: Optional[str] = None,
) -> MonthKPIs:
    """KPIs del mes (y variaciones frente al mes anterior), siempre sin contar
    los traspasos internos."""
    if previous_month is None:
        previous_month = (pd.Period(month, freq="M") - 1).strftime("%Y-%m")

    flows = effective_flows(df_all, accounts)
    status = card_charge_status(df_all, accounts)

    def _period_stats(m: str) -> tuple[float, float, float]:
        sub = flows[flows["month"] == m]
        ingresos = float(sub[sub["amount"] > 0]["amount"].sum())
        gastos = float(-sub[sub["amount"] < 0]["amount"].sum())
        return ingresos, gastos, ingresos - gastos

    ingresos, gastos, ahorro = _period_stats(month)
    prev_i, prev_g, prev_a = _period_stats(previous_month)
    tasa = (ahorro / ingresos) if ingresos > 0 else 0.0
    prev_tasa = (prev_a / prev_i) if prev_i > 0 else 0.0

    month_end = pd.Period(month, freq="M").to_timestamp(how="end")
    liquidez = _liquidity_at(df_all, accounts, month_end)
    prev_end = (pd.Period(month, freq="M") - 1).to_timestamp(how="end")
    prev_liquidez = _liquidity_at(df_all, accounts, prev_end)

    gasto_medio = _avg_expense_last_months(flows, month, months=6)
    colchon = (liquidez / gasto_medio) if gasto_medio > 0 else 0.0
    prev_gasto_medio = _avg_expense_last_months(flows, previous_month, months=6)
    prev_colchon = (prev_liquidez / prev_gasto_medio) if prev_gasto_medio > 0 else 0.0

    sub_all = df_all[df_all["month"] == month]
    traspasos = float(-sub_all[
        (sub_all["amount"] < 0)
        & (sub_all["is_internal"].astype(bool) | sub_all["is_paired"].astype(bool))
    ]["amount"].sum())

    kpis = MonthKPIs(
        month=month,
        ingresos=ingresos,
        gastos=gastos,
        ahorro_neto=ahorro,
        tasa_ahorro=tasa,
        liquidez=liquidez,
        meses_colchon=colchon,
        traspasos_mes=traspasos,
        prev_ingresos=prev_i,
        prev_gastos=prev_g,
        prev_ahorro_neto=prev_a,
        prev_tasa_ahorro=prev_tasa,
        prev_liquidez=prev_liquidez,
        prev_meses_colchon=prev_colchon,
    )
    kpis.avisos.extend(status.warnings)
    return kpis


# ---------------------------------------------------------------------------
# Series y agregaciones para graficos
# ---------------------------------------------------------------------------


def monthly_series(flows: pd.DataFrame) -> pd.DataFrame:
    """Ingresos vs gastos vs ahorro por mes."""
    if flows.empty:
        return pd.DataFrame(columns=["month", "Ingresos", "Gastos", "Ahorro"])
    monthly = flows.groupby("month")["amount"].agg(
        Ingresos=lambda s: float(s[s > 0].sum()),
        Gastos=lambda s: float(-s[s < 0].sum()),
    )
    monthly["Ahorro"] = monthly["Ingresos"] - monthly["Gastos"]
    return monthly.reset_index().sort_values("month")


def expenses_by_category_month(flows: pd.DataFrame) -> pd.DataFrame:
    """Gasto por categoria apilado por mes (gastos en positivo)."""
    if flows.empty:
        return pd.DataFrame()
    exp = flows[flows["amount"] < 0].copy()
    exp["gasto"] = -exp["amount"]
    pivot = exp.pivot_table(index="month", columns="category", values="gasto",
                            aggfunc="sum", fill_value=0.0)
    return pivot.sort_index()


def expenses_by_category_month_detail(
    flows: pd.DataFrame, month: str
) -> pd.DataFrame:
    """Donut del mes: gasto por categoria (y subcategoria si existe)."""
    if flows.empty:
        return pd.DataFrame()
    exp = flows[(flows["amount"] < 0) & (flows["month"] == month)].copy()
    if exp.empty:
        return pd.DataFrame()
    # fillna antes de agrupar: pandas 3 devuelve grupos vacios si alguna clave
    # de agrupacion contiene NaN junto a columnas de tipo Arrow string.
    exp["category"] = exp["category"].fillna("(sin categoria)")
    exp["subcategory"] = exp["subcategory"].fillna("")
    exp["gasto"] = -exp["amount"]
    group_cols = ["category", "subcategory"] if "subcategory" in exp.columns else ["category"]
    return exp.groupby(group_cols)["gasto"].sum().reset_index().sort_values("gasto", ascending=False)


def fixed_vs_variable(flows: pd.DataFrame, month: Optional[str] = None) -> pd.DataFrame:
    """Gastos fijos vs variables (por mes o total)."""
    if flows.empty:
        return pd.DataFrame()
    exp = flows[flows["amount"] < 0].copy()
    if month:
        exp = exp[exp["month"] == month]
    exp["gasto"] = -exp["amount"]
    exp["tipo"] = exp["is_fixed"].map({1: "Fijos", 0: "Variables"}).fillna("Sin clasificar")
    return exp.groupby(["month", "tipo"])["gasto"].sum().reset_index()


def top_merchants(flows: pd.DataFrame, month: Optional[str] = None, n: int = 10) -> pd.DataFrame:
    """Top n comercios o conceptos por gasto."""
    if flows.empty:
        return pd.DataFrame()
    exp = flows[flows["amount"] < 0].copy()
    if month:
        exp = exp[exp["month"] == month]
    if exp.empty:
        return pd.DataFrame()
    exp["gasto"] = -exp["amount"]
    return (
        exp.groupby("merchant")["gasto"].sum().sort_values(ascending=False).head(n).reset_index()
    )


def balance_evolution(df_all: pd.DataFrame, accounts: list[Account]) -> pd.DataFrame:
    """Evolucion del saldo por cuenta, por tipo de cuenta y total.

    Parte del saldo inicial de cada cuenta y va acumulando movimientos
    (incluidos los traspasos internos: el saldo de cada cuenta si los refleja).
    """
    frames: list[pd.DataFrame] = []
    for account in accounts:
        sub = df_all[df_all["account_id"] == account.id].sort_values("date")
        running = float(account.initial_balance)
        rows = [{"date": sub["date"].min() if not sub.empty else pd.NaT,
                 "Cuenta": account.name, "Tipo": account.type, "saldo": running}]
        for _, tx in sub.iterrows():
            running += float(tx["amount"])
            rows.append({"date": tx["date"], "Cuenta": account.name,
                         "Tipo": account.type, "saldo": running})
        frames.append(pd.DataFrame(rows))
    if not frames:
        return pd.DataFrame()
    result = pd.concat(frames, ignore_index=True).dropna(subset=["date"])
    if result.empty:
        return result
    total = (
        result.groupby("date")["saldo"].sum().reset_index()
        .assign(Cuenta="Total", Tipo="total")
    )
    by_type = (
        result.groupby(["date", "Tipo"])["saldo"].sum().reset_index()
        .assign(Cuenta=lambda d: "Tipo: " + d["Tipo"])
    )
    return pd.concat([result, by_type, total], ignore_index=True).sort_values("date")


def category_month_vs_average(
    flows: pd.DataFrame, month: str, months_back: int = 3
) -> pd.DataFrame:
    """Gasto del mes por categoria frente a la media de los 3-6 meses
    anteriores. Devuelve columnas: category, mes, media_previa, ratio."""
    if flows.empty:
        return pd.DataFrame()
    exp = flows[flows["amount"] < 0].copy()
    exp["gasto"] = -exp["amount"]
    month_period = pd.Period(month, freq="M")
    cur = exp[exp["month"] == month].groupby("category")["gasto"].sum()
    prev_mask = exp["date"].dt.to_period("M").apply(
        lambda p: (month_period - months_back) <= p < month_period
    )
    prev = exp[prev_mask].groupby("category")["gasto"].mean()
    result = pd.DataFrame({"mes": cur, "media_previa": prev}).fillna(0.0)
    result["ratio"] = result.apply(
        lambda r: (r["mes"] / r["media_previa"]) if r["media_previa"] > 0 else None, axis=1
    )
    return result.reset_index().sort_values("mes", ascending=False)


# ---------------------------------------------------------------------------
# Recurrentes y alertas
# ---------------------------------------------------------------------------


def detect_recurring(flows: pd.DataFrame, amount_tolerance: float = 0.10) -> pd.DataFrame:
    """Gastos recurrentes y suscripciones: mismo concepto (merchant) e importe
    similar (±10%) en 2 o mas meses consecutivos."""
    if flows.empty:
        return pd.DataFrame()
    exp = flows[flows["amount"] < 0].copy()
    exp["gasto"] = -exp["amount"]
    grouped = exp.groupby(["merchant", "category"])["gasto"].agg(["mean", "count"]).reset_index()
    recurring_rows = []
    for _, row in grouped.iterrows():
        subset = exp[(exp["merchant"] == row["merchant"]) & (exp["category"] == row["category"])]
        months = sorted(subset["month"].unique())
        # Busca la racha consecutiva mas larga con importes similares.
        streak: list[str] = []
        best: list[str] = []
        prev_period: Optional[pd.Period] = None
        for m in months:
            period = pd.Period(m, freq="M")
            if prev_period is not None and (period - prev_period).n != 1:
                streak = []
            streak.append(m)
            if len(streak) > len(best):
                best = list(streak)
            prev_period = period
        if len(best) < 2:
            continue
        sub_best = subset[subset["month"].isin(best)]
        mean_amount = float(sub_best["gasto"].mean())
        similar = sub_best[
            sub_best["gasto"].between(mean_amount * (1 - amount_tolerance),
                                      mean_amount * (1 + amount_tolerance))
        ]
        similar_months = sorted(similar["month"].unique())
        # Recuenta la racha solo con los meses de importe similar.
        streak, best = [], []
        prev_period = None
        for m in similar_months:
            period = pd.Period(m, freq="M")
            if prev_period is not None and (period - prev_period).n != 1:
                streak = []
            streak.append(m)
            if len(streak) > len(best):
                best = list(streak)
            prev_period = period
        if len(best) >= 2:
            recurring_rows.append({
                "merchant": row["merchant"],
                "category": row["category"],
                "importe_medio": round(float(similar[similar["month"].isin(best)]["gasto"].mean()), 2),
                "meses_consecutivos": len(best),
                "ultimo_mes": best[-1],
            })
    if not recurring_rows:
        return pd.DataFrame()
    return pd.DataFrame(recurring_rows).sort_values(
        ["meses_consecutivos", "importe_medio"], ascending=False
    )


def detect_alerts(
    flows: pd.DataFrame, avg_over_months: int = 3, threshold: float = 1.25,
    spike_factor: float = 3.0,
) -> tuple[list[str], list[str]]:
    """Alertas del periodo:

    - Categorias que superan su media historica (meses anteriores) en mas de
      un 25 %.
    - Movimientos inusualmente altos (mas de ``spike_factor`` veces la media
      de su categoria).

    Devuelve ``(alertas_categoria, movimientos_inusuales)`` como listas de
    mensajes.
    """
    category_alerts: list[str] = []
    unusual: list[str] = []
    if flows.empty:
        return category_alerts, unusual
    exp = flows[flows["amount"] < 0].copy()
    if exp.empty:
        return category_alerts, unusual
    exp["gasto"] = -exp["amount"]
    exp["period"] = exp["date"].dt.to_period("M")

    latest_month = exp["month"].max()
    month_period = pd.Period(latest_month, freq="M")
    cur = exp[exp["month"] == latest_month].groupby("category")["gasto"].sum()
    prev = exp[
        (exp["period"] < month_period)
        & (exp["period"] >= month_period - avg_over_months)
    ].groupby("category")["gasto"].mean()
    for category, gasto in cur.items():
        media = prev.get(category, 0.0)
        if media > 0 and gasto > media * threshold:
            category_alerts.append(
                f"{category}: {gasto:.2f} EUR este mes, un "
                f"{(gasto / media - 1) * 100:.0f} % por encima de su media de "
                f"los ultimos {avg_over_months} meses ({media:.2f} EUR)."
            )
    # Movimientos inusualmente altos frente a la media de su categoria.
    for category, group in exp.groupby("category"):
        media = float(group["gasto"].mean())
        if media <= 0:
            continue
        spikes = group[group["gasto"] > media * spike_factor]
        for _, tx in spikes.iterrows():
            unusual.append(
                f"{tx['date'].strftime('%d/%m/%Y')} {tx['merchant']}: "
                f"{tx['gasto']:.2f} EUR en {category} (media {media:.2f} EUR)."
            )
    return category_alerts, unusual


# ---------------------------------------------------------------------------
# Exportacion
# ---------------------------------------------------------------------------


def monthly_summary(flows: pd.DataFrame) -> pd.DataFrame:
    """Resumen mensual (ingresos, gastos, ahorro por mes y categoria)."""
    if flows.empty:
        return pd.DataFrame()
    exp = flows[flows["amount"] < 0].copy()
    exp["gasto"] = -exp["amount"]
    gasto_cat = exp.pivot_table(index="month", columns="category", values="gasto",
                                aggfunc="sum", fill_value=0.0)
    resumen = monthly_series(flows).set_index("month")
    return resumen.join(gasto_cat, how="left").fillna(0.0).reset_index()

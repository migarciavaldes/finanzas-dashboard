"""Aplicacion Streamlit (MVP) para gestionar las finanzas de un hogar.

Ejecutar con:  streamlit run app.py

MVP incluido:
- Importar BBVA (Excel) y CaixaBank (CSV) con validacion de cadena de saldos,
  deduplicacion por huella y pantalla de revision editable.
- Emparejamiento de traspasos internos (etiquetas + parejas entre cuentas).
- Categorizacion basica con cola de movimientos sin clasificar.
- KPIs del mes y 3 graficos (ingresos/gastos/ahorro, categorias, saldo).

Todo se almacena en local (SQLite en data/finanzas_hogar.db); no se envia
ningun dato a servicios externos.
"""

from __future__ import annotations

import sys
from datetime import date
from pathlib import Path
from typing import Any, Optional

import pandas as pd
import plotly.express as px
import plotly.graph_objects as go
import streamlit as st

sys.path.insert(0, str(Path(__file__).resolve().parent))

import analytics  # noqa: E402
import categorizer  # noqa: E402
import db  # noqa: E402
import transfers  # noqa: E402
from db import Account, PendingTx  # noqa: E402
from importers.bbva import parse_bbva  # noqa: E402
from importers.caixabank import parse_caixabank  # noqa: E402
from importers.common import validate_balance_chain  # noqa: E402

st.set_page_config(page_title="Finanzas del hogar (MVP)", page_icon="🏠", layout="wide")


# ---------------------------------------------------------------------------
# Arranque y utilidades
# ---------------------------------------------------------------------------


@st.cache_resource
def init_database() -> None:
    db.init_db()
    ensure_card_account()


def ensure_card_account() -> None:
    """Cuenta virtual 'Tarjeta de credito' para los 'Recibo tarjeta credito' BBVA."""
    if not any(a.is_card_account for a in db.list_accounts()):
        db.create_account(
            name="Tarjeta de crédito (BBVA)",
            bank="BBVA",
            iban=None,
            type_="tarjeta",
            holders="",
            initial_balance=0.0,
            is_card_account=True,
        )


init_database()


def eur(value: float) -> str:
    return f"{value:,.2f} €".replace(",", "X").replace(".", ",").replace("X", ".")


def parse_upload(name: str, data: bytes) -> tuple[list[PendingTx], dict[str, Any], list[str]]:
    """Detecta el formato por extension (MVP: xlsx BBVA, csv CaixaBank)."""
    suffix = Path(name).suffix.lower()
    tmp = Path("/tmp") / name
    tmp.write_bytes(data)
    if suffix in (".xlsx", ".xls"):
        return parse_bbva(tmp, Account(id=0, name="", bank="", iban=None, type="",
                                       holders="", initial_balance=0.0))
    if suffix == ".csv":
        return parse_caixabank(tmp)
    raise ValueError(f"Formato no soportado en el MVP: {suffix} (usa xlsx o csv)")


def run_post_import() -> None:
    """Tras guardar: marca traspasos por etiqueta y aplica las parejas claras
    entre cuentas; los dudosos quedan en la pantalla de Traspasos."""
    all_txs = db.query_transactions()
    transfers.detect_label_based(all_txs)
    clear, _ambiguous = transfers.find_pair_candidates(db.query_transactions())
    transfers.apply_pairs(clear)


# ---------------------------------------------------------------------------
# Barra lateral
# ---------------------------------------------------------------------------

st.sidebar.title("🏠 Finanzas del hogar")
page = st.sidebar.radio(
    "Sección",
    ["📊 Panel", "📥 Importar", "🏷️ Categorizar", "🔁 Traspasos", "🏦 Cuentas"],
)
st.sidebar.caption("MVP · todo en local · SQLite · sin servicios externos")

# ---------------------------------------------------------------------------
# Pagina: Panel (KPIs del mes + 3 graficos)
# ---------------------------------------------------------------------------

if page == "📊 Panel":
    st.title("📊 Panel")
    accounts = get_accounts = db.list_accounts()

    view = st.radio(
        "Vista", ["Hogar", "Personal", "Común"], horizontal=True,
        help="Hogar = todas las cuentas sin traspasos internos.",
    )
    type_filter = {"Hogar": None, "Personal": {"personal", "tarjeta"}, "Común": {"comun"}}[view]
    view_accounts = [a for a in accounts if type_filter is None or a.type in type_filter]

    df_all = analytics.load_dataframe(account_ids=[a.id for a in view_accounts] or None)
    if df_all.empty:
        st.info("Todavía no hay movimientos. Importa un extracto en '📥 Importar'.")
        st.stop()

    months = sorted(df_all["month"].unique())
    c1, c2 = st.columns(2)
    month_from, month_to = c1.select_slider(
        "Rango de meses", options=months, value=(months[0], months[-1]))
    selected_accounts = c2.multiselect(
        "Cuentas", [a.name for a in view_accounts],
        default=[a.name for a in view_accounts])

    mask = (df_all["month"] >= month_from) & (df_all["month"] <= month_to)
    df_period = df_all[mask]
    if selected_accounts:
        df_period = df_period[df_period["account_name"].isin(selected_accounts)]

    latest_month = df_period["month"].max()
    kpis = analytics.month_kpis(df_period, view_accounts, latest_month)

    st.subheader(f"KPIs de {latest_month}")
    k1, k2, k3, k4, k5, k6 = st.columns(6)
    k1.metric("Ingresos", eur(kpis.ingresos),
              delta=eur(kpis.ingresos - kpis.prev_ingresos) if kpis.prev_ingresos else None)
    k2.metric("Gastos", eur(kpis.gastos),
              delta=eur(kpis.gastos - kpis.prev_gastos) if kpis.prev_gastos else None)
    k3.metric("Ahorro neto", eur(kpis.ahorro_neto),
              delta=eur(kpis.ahorro_neto - kpis.prev_ahorro_neto) if kpis.prev_ahorro_neto else None)
    k4.metric("Tasa de ahorro", f"{kpis.tasa_ahorro * 100:.1f} %",
              delta=f"{(kpis.tasa_ahorro - kpis.prev_tasa_ahorro) * 100:+.1f} pp")
    k5.metric("Liquidez total", eur(kpis.liquidez),
              delta=eur(kpis.liquidez - kpis.prev_liquidez) if kpis.prev_liquidez else None)
    k6.metric("Meses de colchón", f"{kpis.meses_colchon:.1f}",
              delta=f"{kpis.meses_colchon - kpis.prev_meses_colchon:+.1f}",
              help="Liquidez / gasto mensual medio de los últimos 6 meses.")
    st.caption(f"🔁 Traspasos del mes: **{eur(kpis.traspasos_mes)}** "
               "(excluidos de ingresos y gastos)")
    for warning in kpis.avisos:
        st.warning(warning)

    flows = analytics.effective_flows(df_period, view_accounts)

    # Grafico 1: ingresos vs gastos vs ahorro por mes.
    st.markdown("**Ingresos vs gastos vs ahorro por mes**")
    serie = analytics.monthly_series(flows)
    if not serie.empty:
        fig = go.Figure()
        fig.add_bar(x=serie["month"], y=serie["Ingresos"], name="Ingresos")
        fig.add_bar(x=serie["month"], y=serie["Gastos"], name="Gastos")
        fig.add_scatter(x=serie["month"], y=serie["Ahorro"], name="Ahorro",
                        mode="lines+markers")
        fig.update_layout(barmode="group", height=400, margin=dict(l=10, r=10, t=10, b=10))
        st.plotly_chart(fig, use_container_width=True)

    g1, g2 = st.columns(2)

    # Grafico 2: gasto por categoria (donut del ultimo mes).
    with g1:
        st.markdown(f"**Gasto por categoría — {latest_month}**")
        donut = analytics.expenses_by_category_month_detail(flows, latest_month)
        if not donut.empty:
            labels = donut.apply(
                lambda r: r["category"] + (f" / {r['subcategory']}" if r["subcategory"] else ""),
                axis=1,
            )
            fig = px.pie(names=labels, values=donut["gasto"], hole=0.45)
            fig.update_layout(height=400, margin=dict(l=10, r=10, t=10, b=10))
            st.plotly_chart(fig, use_container_width=True)
        else:
            st.info("Sin gastos en el mes seleccionado.")

    # Grafico 3: evolucion del saldo.
    with g2:
        st.markdown("**Evolución del saldo**")
        evol = analytics.balance_evolution(df_period, view_accounts)
        if not evol.empty:
            fig = go.Figure()
            tot = evol[evol["Cuenta"] == "Total"]
            fig.add_scatter(x=tot["date"], y=tot["saldo"], name="Total", mode="lines")
            if st.checkbox("Mostrar cada cuenta", value=False, key="evol_cuentas"):
                for name, group in evol[evol["Cuenta"] != "Total"].groupby("Cuenta"):
                    fig.add_scatter(x=group["date"], y=group["saldo"], name=name, mode="lines")
            fig.update_layout(height=400, margin=dict(l=10, r=10, t=10, b=10))
            st.plotly_chart(fig, use_container_width=True)

    with st.expander("Tabla de movimientos del periodo"):
        cols = ["date", "account_name", "concept", "detail", "amount", "category"]
        st.dataframe(
            df_period[cols].sort_values("date", ascending=False),
            use_container_width=True, hide_index=True,
            column_config={
                "date": st.column_config.DateColumn("fecha", format="DD/MM/YYYY"),
                "amount": st.column_config.NumberColumn("importe", format="%.2f"),
            },
        )

# ---------------------------------------------------------------------------
# Pagina: Importar
# ---------------------------------------------------------------------------

elif page == "📥 Importar":
    st.title("📥 Importar extractos (MVP)")
    st.caption("BBVA: Excel con hoja 'Informe BBVA'. CaixaBank: CSV separador ';'. "
               "Los ficheros llegan del más reciente al más antiguo: se ordenan "
               "al importar. La cuenta de CaixaBank se identifica por el IBAN de "
               "los metadatos.")

    uploaded = st.file_uploader("Fichero de movimientos", type=["xlsx", "xls", "csv"])
    if uploaded is not None:
        try:
            txs, meta, warnings = parse_upload(uploaded.name, uploaded.getvalue())
        except Exception as exc:  # errores claros de los importadores
            st.error(f"No se pudo importar: {exc}")
            st.stop()

        m1, m2, m3 = st.columns(3)
        m1.metric("Movimientos leídos", meta.get("filas_leidas", len(txs)))
        if meta.get("rango_fechas"):
            m2.metric("Desde", meta["rango_fechas"][0].strftime("%d/%m/%Y"))
            m3.metric("Hasta", meta["rango_fechas"][1].strftime("%d/%m/%Y"))
        if meta.get("iban"):
            st.markdown(f"**IBAN detectado:** `{meta['iban']}`")
        if meta.get("titulares"):
            st.markdown(f"**Titulares:** {', '.join(meta['titulares'])}")
        if meta.get("saldo_disponible") is not None:
            st.markdown(f"**Saldo disponible (cabecera):** {eur(meta['saldo_disponible'])}")

        account: Optional[Account] = None
        if meta.get("banco") == "CaixaBank":
            account = db.get_account_by_iban(meta.get("iban") or "")
            if account is None:
                st.warning("El IBAN no existe todavía: crea la cuenta para continuar.")
                with st.form("nueva_cuenta_caixa"):
                    name = st.text_input("Nombre de la cuenta", value="CaixaBank nueva")
                    type_ = st.selectbox(
                        "Tipo", ["personal", "comun", "ahorro"],
                        index=1 if len(meta.get("titulares", [])) > 1 else 0,
                        format_func=lambda x: {"comun": "común"}.get(x, x),
                        help="Más de un titular sugiere cuenta común.")
                    holders = st.text_input("Titular(es)",
                                            value=", ".join(meta.get("titulares", [])))
                    if st.form_submit_button("Crear cuenta e importar"):
                        db.create_account(name, "CaixaBank", meta.get("iban"),
                                          type_, holders, 0.0)
                        st.rerun()
                st.stop()
        else:  # BBVA
            bbva_accounts = [a for a in db.list_accounts()
                             if a.bank.lower() == "bbva" and not a.is_card_account]
            if not bbva_accounts:
                st.warning("No hay ninguna cuenta BBVA. Créala en '🏦 Cuentas'.")
                st.stop()
            account = st.selectbox("Cuenta BBVA de destino", bbva_accounts,
                                   format_func=lambda a: a.name)

        assert account is not None

        # Validacion de cadena de saldos.
        chain_warnings = validate_balance_chain(txs, meta.get("saldo_disponible"))
        if chain_warnings:
            st.subheader("⚠️ Validación de saldos")
            for w in chain_warnings:
                st.warning(w)
        else:
            st.success("Cadena de saldos verificada sin saltos.")
        if warnings:
            with st.expander("Avisos del parser", expanded=False):
                for w in warnings:
                    st.write(f"- {w}")

        # Pantalla de revision editable antes de guardar.
        st.subheader("Revisión editable antes de guardar")
        categorizer.categorize_pending(txs, db.list_rules())
        if meta.get("banco") == "CaixaBank":
            categorizer.postprocess_caixabank_returns(txs)
        review = pd.DataFrame([{
            "incluir": True,
            "fecha": t.date,
            "concepto": t.concept,
            "detalle": t.detail,
            "importe": t.amount,
            "saldo": t.balance,
            "categoría": t.category or "",
            "traspaso_interno": t.is_internal,
        } for t in txs])
        category_names = [c["name"] for c in db.list_categories()]
        edited = st.data_editor(
            review, use_container_width=True, hide_index=True,
            column_config={
                "incluir": st.column_config.CheckboxColumn("¿Incluir?"),
                "fecha": st.column_config.DateColumn("fecha", format="DD/MM/YYYY"),
                "importe": st.column_config.NumberColumn("importe", format="%.2f"),
                "saldo": st.column_config.NumberColumn("saldo", format="%.2f"),
                "categoría": st.column_config.SelectboxColumn("categoría",
                                                              options=category_names),
            },
        )

        if st.button("💾 Guardar movimientos", type="primary"):
            to_save: list[PendingTx] = []
            for _, row in edited.iterrows():
                if not bool(row["incluir"]):
                    continue
                fecha = row["fecha"]
                fecha = fecha if isinstance(fecha, date) else fecha.date()
                to_save.append(PendingTx(
                    date=fecha,
                    concept=str(row["concepto"] or ""),
                    detail=str(row["detalle"] or ""),
                    amount=float(row["importe"] or 0.0),
                    balance=None if pd.isna(row["saldo"]) else float(row["saldo"]),
                    category=row["categoría"] or None,
                    is_internal=bool(row["traspaso_interno"]),
                ))
            if not to_save:
                st.error("No hay movimientos marcados para guardar.")
            else:
                inserted, skipped = db.save_transactions(account.id, to_save, uploaded.name)
                run_post_import()
                st.success(
                    f"Guardados {inserted} movimientos en '{account.name}'. "
                    f"Omitidos {skipped} duplicados (misma huella).")

        with st.expander("ℹ️ Cómo funciona la deduplicación"):
            st.write(
                "La huella es cuenta + fecha + concepto (+ detalle en BBVA) + "
                "importe + saldo + n.º de ocurrencia dentro del fichero. "
                "Movimientos idénticos legítimos del mismo día se conservan "
                "gracias al contador; al recargar un fichero solo se omiten "
                "los movimientos ya existentes.")

# ---------------------------------------------------------------------------
# Pagina: Categorizar
# ---------------------------------------------------------------------------

elif page == "🏷️ Categorizar":
    st.title("🏷️ Cola de clasificación")
    st.caption("Movimientos sin categoría. La palabra clave que escribas se "
               "guarda como regla para el futuro.")
    uncategorized = [tx for tx in db.query_transactions() if not tx.get("category")]
    if not uncategorized:
        st.success("Todo categorizado. 🎉")
    categories = db.list_categories()
    cat_names = [c["name"] for c in categories]
    for tx in uncategorized[:100]:
        with st.expander(
            f"{tx['date']} · {tx['amount']:+.2f} € · {tx['account_name']} — "
            f"{tx['concept'] or tx['detail']}"):
            c1, c2 = st.columns(2)
            category = c1.selectbox("Categoría", cat_names, key=f"cat_{tx['id']}")
            subcats = [s["name"] for s in db.list_subcategories()
                       if s["category_name"] == category]
            subcategory = c2.selectbox("Subcategoría (opcional)", [""] + subcats,
                                       key=f"sub_{tx['id']}")
            cat_info = next(c for c in categories if c["name"] == category)
            is_fixed = st.checkbox("Gasto/ingreso fijo", value=bool(cat_info["is_fixed"]),
                                   key=f"fix_{tx['id']}")
            keyword = st.text_input("Guardar regla con la palabra clave (opcional)",
                                    key=f"kw_{tx['id']}")
            if st.button("Guardar", key=f"save_{tx['id']}"):
                db.update_transaction(tx["id"], category=category,
                                      subcategory=subcategory or None,
                                      is_fixed=is_fixed)
                if subcategory:
                    db.add_subcategory(category, subcategory)
                if keyword.strip():
                    db.add_rule(keyword.strip(), category,
                                kind=cat_info["kind"], is_fixed=is_fixed)
                st.rerun()

    st.divider()
    st.subheader("Reglas guardadas")
    rules_df = pd.DataFrame(db.list_rules())
    if not rules_df.empty:
        st.dataframe(rules_df[["keyword", "field", "category", "kind", "is_fixed"]],
                     use_container_width=True, hide_index=True)

# ---------------------------------------------------------------------------
# Pagina: Traspasos
# ---------------------------------------------------------------------------

elif page == "🔁 Traspasos":
    st.title("🔁 Traspasos internos")
    st.caption("Excluidos de ingresos y gastos (se mantienen en el saldo de "
               "cada cuenta). Emparejamiento: salida y entrada de importe "
               "opuesto en cuentas propias con ≤ 3 días de diferencia, sin "
               "depender del texto del concepto.")

    st.subheader("Etiquetas")
    labels_df = pd.DataFrame(db.list_transfer_labels())
    if not labels_df.empty:
        edited_labels = st.data_editor(
            labels_df, use_container_width=True, hide_index=True,
            column_config={"treatment": st.column_config.SelectboxColumn(
                "tratamiento", options=["interno", "gasto"])},
        )
        if st.button("Guardar cambios de etiquetas"):
            for _, row in edited_labels.iterrows():
                db.update_transfer_label(row["id"], row["treatment"])
            run_post_import()
            st.success("Etiquetas actualizadas y traspasos re-marcados.")
    with st.form("nueva_etiqueta"):
        new_label = st.text_input("Nueva etiqueta (se busca en concepto y detalle)")
        treatment = st.selectbox("Tratamiento", ["interno", "gasto"])
        if st.form_submit_button("Añadir etiqueta"):
            if new_label.strip():
                db.add_transfer_label(new_label.strip(), treatment)
                run_post_import()
                st.rerun()

    st.divider()
    st.subheader("Emparejamiento entre cuentas")
    all_txs = db.query_transactions()
    clear, ambiguous = transfers.find_pair_candidates(all_txs)
    if clear:
        st.markdown(f"**{len(clear)} pareja(s) clara(s) pendientes de aplicar:**")
        for out, inn in clear:
            st.write(f"- Salida {out['date']} {out['amount']:+.2f} € en "
                     f"**{out['account_name']}** ↔ Entrada {inn['date']} "
                     f"{inn['amount']:+.2f} € en **{inn['account_name']}**")
        if st.button("✅ Aplicar parejas claras"):
            transfers.apply_pairs(clear)
            st.rerun()
    if ambiguous:
        st.markdown("**Casos dudosos (varios candidatos): confirma cada uno.**")
        for options in ambiguous:
            out, inn = options[0]
            labels = [f"{o['date']} {o['amount']:+.2f} € ({o['account_name']}) ↔ "
                      f"{i['date']} {i['amount']:+.2f} € ({i['account_name']})"
                      for o, i in options]
            choice = st.selectbox(
                f"Salida {out['date']} {out['amount']:+.2f} € en {out['account_name']}",
                options=range(len(labels)),
                format_func=lambda i, _l=labels: _l[i],
                key=f"amb_{out['id']}")
            b1, b2 = st.columns(2)
            if b1.button("Emparejar", key=f"pair_{out['id']}"):
                transfers.apply_pairs([options[choice]])
                st.rerun()
            if b2.button("No es traspaso", key=f"notpair_{out['id']}"):
                transfers.reject_pairs([options[choice]])
                st.rerun()
    if not clear and not ambiguous:
        st.success("No hay parejas pendientes de revisión.")

    st.subheader("Traspasos marcados")
    paired = [t for t in all_txs if t.get("is_paired")]
    if paired:
        st.dataframe(pd.DataFrame([{
            "id": t["id"], "fecha": t["date"], "cuenta": t["account_name"],
            "concepto": t["concept"], "importe": t["amount"],
        } for t in paired]), use_container_width=True, hide_index=True)
        paired_ids = [t["id"] for t in paired]
        ids = st.multiselect("Desmarcar traspasos (id)", paired_ids)
        if ids and st.button("Desmarcar"):
            transfers.unpair(ids)
            st.rerun()
    else:
        st.caption("Ningún traspaso emparejado todavía.")

# ---------------------------------------------------------------------------
# Pagina: Cuentas
# ---------------------------------------------------------------------------

elif page == "🏦 Cuentas":
    st.title("🏦 Cuentas")
    for acc in db.list_accounts():
        with st.expander(f"{acc.name} · {acc.bank} · {acc.type}"):
            c1, c2 = st.columns(2)
            name = c1.text_input("Nombre", acc.name, key=f"an_{acc.id}")
            bank = c2.text_input("Banco", acc.bank, key=f"ab_{acc.id}")
            c3, c4, c5 = st.columns(3)
            iban = c3.text_input("IBAN", acc.iban or "", key=f"ai_{acc.id}")
            type_options = ["personal", "comun", "ahorro", "tarjeta"]
            type_ = c4.selectbox("Tipo", type_options,
                                 index=type_options.index(acc.type) if acc.type in type_options else 0,
                                 format_func=lambda x: {"comun": "común"}.get(x, x),
                                 key=f"at_{acc.id}")
            holders = c5.text_input("Titular(es)", acc.holders, key=f"ah_{acc.id}")
            initial = st.number_input("Saldo inicial (€)", value=float(acc.initial_balance),
                                      key=f"ab0_{acc.id}")
            b1, b2 = st.columns(2)
            if b1.button("Guardar cambios", key=f"as_{acc.id}"):
                db.update_account(acc.id, name=name, bank=bank, iban=iban or None,
                                  type_=type_, holders=holders,
                                  initial_balance=initial)
                st.rerun()
            if b2.button("🗑️ Eliminar cuenta", key=f"ad_{acc.id}"):
                db.delete_account(acc.id)
                st.rerun()

    st.divider()
    st.subheader("Nueva cuenta")
    with st.form("nueva_cuenta"):
        c1, c2 = st.columns(2)
        name = c1.text_input("Nombre")
        bank = c2.text_input("Banco")
        c3, c4 = st.columns(2)
        iban = c3.text_input("IBAN (opcional)")
        type_ = c4.selectbox("Tipo", ["personal", "comun", "ahorro"],
                             format_func=lambda x: {"comun": "común"}.get(x, x))
        holders = st.text_input("Titular(es)")
        initial = st.number_input("Saldo inicial (€)", value=0.0)
        if st.form_submit_button("Crear cuenta"):
            if name.strip():
                db.create_account(name.strip(), bank.strip(), iban.strip() or None,
                                  type_, holders.strip(), initial)
                st.rerun()
            else:
                st.error("El nombre es obligatorio.")

    st.divider()
    st.subheader("🗺️ Mapeo de columnas (BBVA)")
    st.caption("Guardado por cuenta para las próximas cargas: nombre de columna "
               "del fichero → campo interno. Vacío = detección automática.")
    for acc in db.list_accounts():
        with st.expander(f"{acc.name} ({acc.bank})"):
            new_mapping: dict[str, str] = {}
            for label in ["FECHA VALOR", "FECHA", "CONCEPTO", "MOVIMIENTO",
                          "IMPORTE", "DISPONIBLE", "OBSERVACIONES"]:
                new_mapping[label] = st.text_input(
                    label, value=acc.column_mapping.get(label, ""),
                    key=f"map_{acc.id}_{label}",
                    disabled=acc.bank.lower() != "bbva")
            if st.button("Guardar mapeo", key=f"map_save_{acc.id}"):
                db.update_account(acc.id,
                                  column_mapping={k: v for k, v in new_mapping.items() if v})
                st.success("Mapeo guardado.")

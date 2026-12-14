# coding: utf-8
"""KRISTINE quick outgoing invoices: routes, UI, PDF and payments."""

from __future__ import annotations

import os
import re
import threading
import hmac
import html
import json
import smtplib
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from email import policy
from email.message import EmailMessage
from pathlib import Path

from brain_outgoing_pdf import render_dunning_pdf, render_invoice_pdf
from brain_regie_summary_pdf import render_regie_summary_pdf
from brain_outgoing_store import OutgoingStore, TAX_MODES


_INSTALLED = False
_SYNC_THREAD_STARTED = False
_WW_PDF_POSITION_CACHE = {}
_WW_PDF_POSITION_CACHE_LOCK = threading.Lock()


def _lg_price_key(value):
    value = html.unescape(str(value or "")).lower().replace(",", ".")
    value = re.sub(r"\b(emulsion)\b", " ", value)
    return re.sub(r"[^a-z0-9.]+", "", value)


def _lg_size_key(unit, container_size=None):
    raw = str(unit or "").strip().lower().replace(",", ".").replace("liter", "l").replace(" ", "")
    if re.fullmatch(r"[a-z]+", raw) and container_size not in (None, ""):
        raw = f"{container_size}{raw}"
    match = re.fullmatch(r"([0-9.]+)ml", raw)
    if match:
        return f"{float(match.group(1)) / 1000:g}l"
    match = re.fullmatch(r"([0-9.]+)l", raw)
    return f"{float(match.group(1)):g}l" if match else raw


def _ten_l_fallback_price(five_l_price):
    return round(float(five_l_price or 0) * 2 * 0.97, 2)


def _offer_order_positions(offer_payload):
    """Return billable order rows from the current KRISTINE offer/order."""
    offer_draft = (offer_payload or {}).get("draft") or {}
    order_number = str(offer_draft.get("offerNumber") or "").strip()
    group_discounts = offer_draft.get("groupDiscounts") or {}
    global_discount = max(
        0.0,
        min(100.0, float((offer_draft.get("financials") or {}).get("discountPercent") or 0)),
    )
    order_positions = []
    for index, position in enumerate(offer_draft.get("positions") or []):
        if position.get("isAlternative") is True:
            continue
        description = str(position.get("text") or "").strip()
        if not description:
            continue
        group_name = str(position.get("groupName") or "").strip()
        group_discount = max(0.0, min(100.0, float(group_discounts.get(group_name) or 0)))
        combined_discount = 100.0 * (
            1.0 - (1.0 - group_discount / 100.0) * (1.0 - global_discount / 100.0)
        )
        order_positions.append({
            "number": str(position.get("number") or index + 1),
            "description": description,
            "quantity": float(position.get("quantity") or 0),
            "unit": str(position.get("unit") or "PA").strip() or "PA",
            "unitPrice": float(position.get("unitPrice") or 0),
            "discountPercent": round(combined_discount, 3),
            "groupName": group_name,
        })
    return order_positions, order_number


def _position_quantity_unit(description):
    match = re.match(
        r"^\s*(\d{1,3}(?:\.\d{3})*(?:,\d+)?|\d+(?:[.,]\d+)?)\s*"
        r"(m²|m2|m³|m3|lfm|Stk\.?|Stück|Stueck|Std\.?|VE|Psch\.?|Pausch\.?|pauschal|"
        r"Liter|Rolle|Dose|Eimer|kg|PA|L|m)(?=\s|$)",
        str(description or ""),
        re.IGNORECASE,
    )
    if not match:
        return 0.0, ""
    raw_quantity = match.group(1)
    if "," in raw_quantity:
        quantity = float(raw_quantity.replace(".", "").replace(",", "."))
    elif raw_quantity.count(".") == 1 and len(raw_quantity.rsplit(".", 1)[1]) != 3:
        quantity = float(raw_quantity)
    else:
        quantity = float(raw_quantity.replace(".", ""))
    raw_unit = match.group(2).rstrip(".")
    normalized = {
        "m2": "m²", "m3": "m³", "stück": "Stk", "stueck": "Stk",
        "psch": "PA", "pausch": "PA", "pauschal": "PA",
    }.get(raw_unit.casefold(), raw_unit)
    return quantity, normalized


def _winworker_order_positions(calculation_payload, line_payload=None):
    """Return accepted WinWorker order rows, enriched with parsed quantity and price data."""
    calculation = (calculation_payload or {}).get("calculation") or {}
    line_rows = (line_payload or {}).get("rows") or []
    order_positions = []
    for index, position in enumerate(calculation.get("positions") or []):
        kind = str(position.get("kind") or "auftrag").strip().lower()
        if kind not in {"auftrag", "nachtrag_auftrag"}:
            continue
        details = line_rows[index] if index < len(line_rows) and isinstance(line_rows[index], dict) else {}
        if details.get("calcIncluded") is False:
            continue
        description = str(
            position.get("shortText") or position.get("title") or position.get("description") or ""
        ).strip()
        if not description:
            continue
        quantity = float(details.get("quantity") or 0)
        unit = str(details.get("unit") or "").strip()
        unit_price = float(details.get("unitPrice") or 0)
        amount = float(position.get("amount") or 0)
        text_quantity, text_unit = _position_quantity_unit(description)
        if text_quantity > 0:
            quantity = text_quantity
        if text_unit:
            unit = text_unit
        if quantity <= 0 or unit_price <= 0:
            quantity = 1.0
            unit = "PA"
            unit_price = amount
        order_positions.append({
            "number": str(position.get("number") or index + 1),
            "description": description,
            "quantity": quantity,
            "unit": unit or "PA",
            "unitPrice": unit_price,
            "discountPercent": 0.0,
            "groupName": "Nachtrag Auftrag" if kind == "nachtrag_auftrag" else "Auftrag",
        })
    return order_positions, str(calculation.get("orderNo") or "").strip()


def _german_number(value):
    raw = str(value or "").strip().replace(" ", "")
    if not raw:
        return 0.0
    if "," in raw:
        raw = raw.replace(".", "").replace(",", ".")
    try:
        return float(raw)
    except ValueError:
        return 0.0


def _normalize_ww_pdf_unit(value):
    raw = str(value or "").strip().rstrip(".")
    folded = raw.casefold().replace("â²", "2").replace("â³", "3").replace("�", "2")
    return {
        "m2": "m²", "m²": "m²", "m3": "m³", "m³": "m³",
        "stk": "Stk", "stück": "Stk", "stueck": "Stk",
        "std": "Std.", "stunden": "Std.", "ve": "VE", "lfm": "lfm",
        "psch": "PA", "pausch": "PA", "pauschal": "PA", "pa": "PA",
    }.get(folded, raw)


def _winworker_order_pdf_positions(pdf_text):
    """Extract selectable fixed-price lines from a WinWorker order-confirmation PDF."""
    text = str(pdf_text or "").replace("\r", "")
    if not re.search(r"Auftragsbest(?:ä|a|�|\u00c3\u00a4)tigung", text, re.IGNORECASE):
        return [], ""
    number_match = re.search(
        r"Auftragsbest(?:ä|a|�|\u00c3\u00a4)tigung[\s\S]{0,180}?Nr\.\s*:\s*([0-9]{6,})",
        text,
        re.IGNORECASE,
    )
    order_number = number_match.group(1) if number_match else ""
    position_pattern = re.compile(
        r"(?m)^\s*(\d+(?:\.\d+)+)\s+"
        r"(\d{1,3}(?:\.\d{3})*(?:,\d+)?|\d+(?:[.,]\d+)?)\s+"
        r"([^\s]+)\s+(.+?)\s*$"
    )
    matches = list(position_pattern.finditer(text))
    positions = []
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        block = text[match.start():end]
        block = re.split(
            r"(?im)^\s*(?:Titelzusammenstellung\s*:|Nettosumme\s*=|Summe\s+[^\n]*)",
            block,
            maxsplit=1,
        )[0]
        money_tokens = re.findall(r"(?<![\d.])\d{1,3}(?:\.\d{3})*,\d{2}(?!\d)", block)
        if len(money_tokens) < 3:
            continue
        quantity = _german_number(match.group(2))
        unit = _normalize_ww_pdf_unit(match.group(3))
        unit_price = _german_number(money_tokens[-2])
        line_total = _german_number(money_tokens[-1])
        if quantity <= 0 or unit_price <= 0 or line_total <= 0:
            continue
        description_block = block
        last_price = description_block.rfind(money_tokens[-1])
        if last_price >= 0:
            description_block = description_block[:last_price]
        unit_price_at = description_block.rfind(money_tokens[-2])
        if unit_price_at >= 0:
            description_block = description_block[:unit_price_at]
        description_block = description_block[match.end(3) - match.start():]
        description_lines = []
        for raw_line in description_block.splitlines():
            line = re.sub(r"\s+", " ", raw_line).strip()
            if not line or re.fullmatch(r"-\s*\d+\s*-", line):
                continue
            if re.match(r"^(?:Menge\s+)?EP\s*\[EUR\]", line, re.IGNORECASE):
                continue
            description_lines.append(line)
        description = " ".join(description_lines).strip(" -")
        if not description:
            continue
        if re.search(r"\bRegiearbeiten\b|Material\s+und\s+Maschinen\s+f(?:ü|u|�)r\s+Regie", description, re.IGNORECASE):
            continue
        positions.append({
            "number": match.group(1),
            "description": description,
            "quantity": quantity,
            "unit": unit or "PA",
            "unitPrice": unit_price,
            "discountPercent": 0.0,
            "groupName": f"Auftrag {order_number}".strip(),
        })
    return positions, order_number


def _extract_pdf_text(path):
    import pymupdf
    with pymupdf.open(str(path)) as document:
        return "\n".join(page.get_text("text") or "" for page in document)


def _winworker_project_pdf_positions(project_catalog):
    """Use the newest real WinWorker order-confirmation PDF as final fallback."""
    catalog = project_catalog or {}
    project = catalog.get("project") or {}
    project_index = str(project.get("projectIndex") or "").strip()
    documents = [
        row for row in (catalog.get("documents") or [])
        if row.get("pdfFound") and str(row.get("path") or "").strip()
    ]
    signature = tuple(sorted(
        (
            str(row.get("path") or ""),
            str(row.get("modified") or row.get("printDateTime") or row.get("documentDate") or ""),
        )
        for row in documents
    ))
    cache_key = project_index or repr(signature)
    with _WW_PDF_POSITION_CACHE_LOCK:
        cached = _WW_PDF_POSITION_CACHE.get(cache_key)
        if cached and cached.get("signature") == signature:
            return cached["positions"], cached["orderNumber"]

    def document_date(row):
        return str(row.get("printDateTime") or row.get("documentDate") or row.get("printDate") or "")

    documents.sort(key=document_date, reverse=True)
    best_positions, best_number = [], ""
    for row in documents:
        try:
            pdf_text = _extract_pdf_text(row.get("path"))
            positions, order_number = _winworker_order_pdf_positions(pdf_text)
        except Exception:
            continue
        if positions:
            best_positions, best_number = positions, order_number or str(row.get("bookNumber") or "")
            break
    with _WW_PDF_POSITION_CACHE_LOCK:
        _WW_PDF_POSITION_CACHE[cache_key] = {
            "signature": signature,
            "positions": best_positions,
            "orderNumber": best_number,
        }
        if len(_WW_PDF_POSITION_CACHE) > 80:
            _WW_PDF_POSITION_CACHE.pop(next(iter(_WW_PDF_POSITION_CACHE)))
    return best_positions, best_number


def _cached_order_pdf_positions(order_pdf_root, project_number):
    project_number = str(project_number or "").strip()
    if not project_number.isdigit():
        return [], ""
    directory = Path(order_pdf_root) / project_number
    try:
        candidates = sorted(directory.glob("*.pdf"), key=lambda path: path.stat().st_mtime, reverse=True)
    except OSError:
        return [], ""
    for path in candidates:
        try:
            positions, order_number = _winworker_order_pdf_positions(_extract_pdf_text(path))
        except Exception:
            continue
        if positions:
            return positions, order_number or path.stem
    return [], ""


def _rtf_to_text(value):
    """Convert the small WinWorker activity RTF subset to readable plain text."""
    source = str(value or "")
    if not source.lstrip().startswith("{\\rtf"):
        return source.strip()
    destinations = {"fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "generator", "txinfo"}
    output = []
    stack = [False]
    index = 0
    while index < len(source):
        char = source[index]
        if char == "{":
            look = source[index + 1:index + 80].lstrip()
            destination = bool(re.match(r"^\\\*", look))
            word = re.match(r"^\\([A-Za-z]+)", look)
            stack.append(stack[-1] or destination or bool(word and word.group(1).lower() in destinations))
            index += 1
            continue
        if char == "}":
            if len(stack) > 1:
                stack.pop()
            index += 1
            continue
        if char != "\\":
            if not stack[-1] and char not in "\r\n":
                output.append(char)
            index += 1
            continue
        if index + 1 >= len(source):
            break
        symbol = source[index + 1]
        if symbol in "{}\\":
            if not stack[-1]:
                output.append(symbol)
            index += 2
            continue
        if symbol == "'" and index + 3 < len(source):
            if not stack[-1]:
                try:
                    output.append(bytes([int(source[index + 2:index + 4], 16)]).decode("cp1252"))
                except (ValueError, UnicodeDecodeError):
                    pass
            index += 4
            continue
        match = re.match(r"\\([A-Za-z]+)(-?\d+)? ?", source[index:])
        if not match:
            index += 2
            continue
        word = match.group(1).lower()
        parameter = match.group(2)
        if not stack[-1]:
            if word in {"par", "line"}:
                output.append("\n")
            elif word == "tab":
                output.append("\t")
            elif word == "u" and parameter is not None:
                codepoint = int(parameter)
                if codepoint < 0:
                    codepoint += 65536
                output.append(chr(codepoint))
        index += len(match.group(0))
    text = "".join(output).replace("\xa0", " ")
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n[ \t]+", "\n", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _project_owner_names(meta):
    contacts = meta.get("projectContacts") if isinstance(meta, dict) else {}
    contacts = contacts if isinstance(contacts, dict) else {}
    owner = contacts.get("owner") if isinstance(contacts.get("owner"), dict) else {}
    names = []
    for prefix in ("woman", "man"):
        name = " ".join(
            str(owner.get(f"{prefix}{field}") or "").strip()
            for field in ("Title", "FirstName", "LastName")
        ).strip()
        if name and name.casefold() not in {item.casefold() for item in names}:
            names.append(name)
    return names


def _split_street_house(value):
    """Split an invoice street line without mistaking digits inside a street name."""
    value = str(value or "").strip()
    match = re.match(r"^(.+?)\s+(\d+[A-Za-z]?(?:\s*/\s*.+|[-/]\S+)?)$", value)
    if not match:
        return value, ""
    return match.group(1).strip(), match.group(2).strip()


def _project_billing_address_payload(meta, data):
    """Patch only the owner's billing address while preserving all other contacts."""
    meta = meta if isinstance(meta, dict) else {}
    data = data if isinstance(data, dict) else {}
    contacts = dict(meta.get("projectContacts") or {})
    owner = dict(contacts.get("owner") or {})
    street, house_number = _split_street_house(data.get("street"))
    owner.update({
        "residentialStreet": street,
        "residentialHouseNumber": house_number,
        "residentialPostalCode": str(data.get("postalCode") or "").strip(),
        "residentialCity": str(data.get("city") or "").strip(),
    })
    contacts["owner"] = owner
    return {"projectContacts": contacts}


def _is_project_closing_invoice(invoice):
    """Return True only for a final invoice, never for TR or an extra invoice."""
    kind = str(invoice.get("kind") or "").upper()
    if kind == "SR":
        return True
    if kind != "RE":
        return False
    run = invoice.get("run") if isinstance(invoice.get("run"), dict) else {}
    text = " ".join((
        str(run.get("label") or ""),
        str(invoice.get("subject") or ""),
        str(invoice.get("notes") or ""),
    ))
    return not re.search(r"\bextra[\s-]*rechnung\b", text, flags=re.I)


def _combined_revenue_summary(rows, year):
    """Merge WW and KRISTINE invoices by invoice number and total them by month."""
    year = int(year)
    unique = {}
    for raw in rows or []:
        number = str(raw.get("invoiceNumber") or raw.get("invoice_number") or "").strip()
        issue_date = str(raw.get("issueDate") or raw.get("issue_date") or "")[:10]
        if not number or not issue_date.startswith(f"{year:04d}-"):
            continue
        source = "WW" if str(raw.get("source") or "").upper() == "WW" else "KRISTINE"
        try:
            month = int(issue_date[5:7])
            net = float(raw.get("netRevenue", raw.get("increment_net", 0)) or 0)
        except (TypeError, ValueError):
            continue
        if month < 1 or month > 12:
            continue
        candidate = {"invoiceNumber": number, "issueDate": issue_date, "month": month, "netRevenue": net, "source": source}
        current = unique.get(number)
        if current is None or source == "WW":
            unique[number] = candidate
    monthly = [{"month": month, "netRevenue": 0.0, "invoiceCount": 0, "wwInvoiceCount": 0, "kristineInvoiceCount": 0} for month in range(1, 13)]
    for row in unique.values():
        target = monthly[row["month"] - 1]
        target["netRevenue"] += row["netRevenue"]
        target["invoiceCount"] += 1
        target["wwInvoiceCount" if row["source"] == "WW" else "kristineInvoiceCount"] += 1
    for target in monthly:
        target["netRevenue"] = round(target["netRevenue"], 2)
    return {
        "year": year,
        "monthlyRevenue": monthly,
        "netRevenue": round(sum(row["netRevenue"] for row in monthly), 2),
        "invoiceCount": sum(row["invoiceCount"] for row in monthly),
        "wwInvoiceCount": sum(row["wwInvoiceCount"] for row in monthly),
        "kristineInvoiceCount": sum(row["kristineInvoiceCount"] for row in monthly),
        "revenueSource": "WinWorker + KRISTINE Ausgangsrechnungen netto · doppelte Rechnungsnummern nur einmal",
    }


def _lg_retail_net_price(product, unit, container_size=None):
    """Return the maintained LG retail gross price as invoice net price."""
    price_file = Path(__file__).with_name("public") / "lg-retail-preisliste-2025.html"
    try:
        source = price_file.read_text(encoding="utf-8")
    except OSError:
        return 0.0
    wanted_product = _lg_price_key(product)
    wanted_size = _lg_size_key(unit, container_size)
    matching_gross_prices = {}
    for raw_product, raw_size, raw_price in re.findall(
        r"<tr><td>(.*?)</td><td>(.*?)</td><td>(.*?)</td></tr>", source, flags=re.I | re.S
    ):
        listed_product = _lg_price_key(re.sub(r"<[^>]+>", "", raw_product))
        if not (listed_product == wanted_product or listed_product.startswith(wanted_product) or wanted_product.startswith(listed_product)):
            continue
        listed_size = _lg_size_key(re.sub(r"<[^>]+>", "", raw_size))
        value = re.sub(r"[^0-9,.]", "", re.sub(r"<[^>]+>", "", raw_price)).replace(".", "").replace(",", ".")
        try:
            matching_gross_prices[listed_size] = float(value)
        except ValueError:
            continue
    gross_price = matching_gross_prices.get(wanted_size, 0.0)
    if not gross_price and wanted_size == "10l" and matching_gross_prices.get("5l"):
        gross_price = _ten_l_fallback_price(matching_gross_prices["5l"])
    if gross_price:
        return round(gross_price / 1.2, 2)
    return 0.0


def _json_error(jsonify, exc, status=400):
    return jsonify({"ok": False, "error": str(exc)}), status


def install(ns):
    global _INSTALLED, _SYNC_THREAD_STARTED
    app = ns.get("app")
    if app is None or _INSTALLED or getattr(app, "_krista_outgoing", False):
        return

    from flask import jsonify, make_response, request, send_file

    base_db = Path(ns.get("DB") or r"N:\OneDrive\Dokumente\Kristine\Daten\kristine_pdf_index_v2.db")
    db_path = Path(os.environ.get("KRISTINE_OUTGOING_DB", str(base_db.parent / "kristine_outgoing_invoices.db")))
    output_root = Path(os.environ.get(
        "KRISTINE_OUTGOING_DIR", r"N:\OneDrive\Dokumente\Kristine\Ausgangsrechnungen"
    ))
    order_pdf_root = Path(os.environ.get(
        "KRISTINE_WW_ORDER_PDF_DIR", str(base_db.parent / "kristine_order_confirmations")
    ))
    store = OutgoingStore(db_path, output_root)
    app.extensions["kristine_outgoing_store"] = store

    search_projects = ns.get("search_projects")
    search_customers = ns.get("ww_address_search")
    search_pdf = ns.get("search_pdf")
    project_document_catalog = ns.get("project_document_catalog")
    terms_fn = ns.get("_terms")
    sql_connection = ns.get("sql_connection")
    ww_hours_source = ns.get("ww_hours_fusion_source")

    def project_by_number(project_number):
        project_number = str(project_number or "").strip()
        if not project_number.isdigit() or not callable(search_projects):
            return None
        terms = terms_fn(project_number) if callable(terms_fn) else [project_number]
        matches = [
            row for row in search_projects(terms, include_metrics=False, limit=20)
            if str(row.get("projectNumber") or "").strip() == project_number
        ]
        if len(matches) != 1:
            return None
        return matches[0]

    def project_recorded_hours_net(project_number, before_date=None, project=None, from_date=None):
        """Sum WinWorker net hours; optionally stop before an ISO date."""
        project = project or project_by_number(project_number)
        if not project or not callable(ww_hours_source):
            return 0.0
        cutoff = str(before_date or "")[:10]
        start = str(from_date or "")[:10]
        grouped = {}
        for row in ww_hours_source([int(project.get("projectIndex") or 0)]):
            day = str(row.get("date") or "")[:10]
            person = str(row.get("finkNumber") or row.get("maIndex") or row.get("employeeName") or "").strip()
            if not day or not person or (cutoff and day >= cutoff) or (start and day < start):
                continue
            key = (day, person)
            grouped[key] = grouped.get(key, 0.0) + float(row.get("netHours") or 0)
        # netHours is already reduced by the recorded pause; do not deduct it twice.
        return round(sum(max(0.0, value) for value in grouped.values()), 4)
    kristine_api_request = ns.get("kristine_api_request")

    def close_finished_project_after_invoice(invoice):
        """Close a finished project after its final invoice; do not touch active projects."""
        if not _is_project_closing_invoice(invoice) or not callable(kristine_api_request):
            return {"closed": False}
        run = invoice.get("run") if isinstance(invoice.get("run"), dict) else {}
        project_number = str(run.get("project_number") or "").strip()
        if not project_number.isdigit() or len(project_number) > 12:
            return {"closed": False}
        payload = kristine_api_request(f"/admin/api/job/{project_number}/meta") or {}
        meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else payload
        if not isinstance(meta, dict) or meta.get("status") != "Fertig – nicht abgerechnet":
            return {"closed": False, "status": str((meta or {}).get("status") or "")}
        result = kristine_api_request(
            f"/admin/api/job/{project_number}/meta", method="PUT", payload={"status": "Geschlossen"}
        ) or {}
        updated = result.get("meta") if isinstance(result.get("meta"), dict) else result
        return {
            "closed": isinstance(updated, dict) and updated.get("status") == "Geschlossen",
            "status": str((updated or {}).get("status") or ""),
        }

    def _mail_recipients_for_project(project_number):
        if not callable(kristine_api_request):
            raise RuntimeError("KRISTINE-Stammdaten sind nicht verfügbar.")
        project_number = str(project_number or "").strip()
        if not project_number or not project_number.isdigit() or len(project_number) > 12:
            raise ValueError("Ungültige Baustellennummer.")
        payload = kristine_api_request(f"/admin/api/job/{project_number}/meta") or {}
        meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else payload
        contacts = meta.get("projectContacts") if isinstance(meta, dict) else {}
        contacts = contacts if isinstance(contacts, dict) else {}
        owner = contacts.get("owner") if isinstance(contacts.get("owner"), dict) else {}
        site_manager = contacts.get("siteManager") if isinstance(contacts.get("siteManager"), dict) else {}
        architect = contacts.get("architect") if isinstance(contacts.get("architect"), dict) else {}
        delivery = contacts.get("deliveryRecipients") if isinstance(contacts.get("deliveryRecipients"), dict) else {}
        selected = delivery.get("invoice") if isinstance(delivery.get("invoice"), dict) else {"owner": True}

        def emails(*values):
            result = []
            for value in values:
                address = str(value or "").strip()
                if address and "@" in address and address.lower() not in {x.lower() for x in result}:
                    result.append(address)
            return result

        owner_emails = emails(owner.get("womanEmail"), owner.get("manEmail"), owner.get("email"))
        if not owner_emails and isinstance(meta, dict):
            owner_emails = emails(meta.get("contactEmail"))
        primary = owner_emails if selected.get("owner", True) else []
        copies = []
        if selected.get("siteManager"):
            copies.extend(emails(site_manager.get("email")))
        if selected.get("architect"):
            copies.extend(emails(architect.get("email")))
        copies = emails(*copies)
        if not primary and copies:
            primary, copies = copies[:1], copies[1:]
        return {"to": primary, "cc": copies}

    def enrich_billing_recipient(invoice):
        # The run is the legally relevant recipient snapshot.  Never mix later
        # master-data changes into a draft preview or an issued invoice PDF.
        return invoice

    def ww_open_items():
        if not callable(sql_connection):
            raise RuntimeError("WinWorker-Verbindung ist nicht verfügbar.")
        con = sql_connection()
        try:
            cur = con.cursor()
            cur.execute("""
                SELECT
                    CONVERT(varchar(36), b.gID) AS sourceId,
                    b.sBuchNummer AS invoiceNumber,
                    b.ProjektIndex AS projectIndex,
                    COALESCE(p.sProjektNummer,b.sProjektNummer,'') AS projectNumber,
                    b.KundenIndex AS customerIndex,
                    COALESCE(k.sFirma,'') AS customerCompany,
                    LTRIM(RTRIM(COALESCE(k.sVorname,'') + ' ' + COALESCE(k.sName,''))) AS customerName,
                    COALESCE(b.sKunde,'') AS customerRaw,
                    COALESCE(k.sStrasse,'') AS street,
                    COALESCE(k.sPLZ,'') AS postalCode,
                    COALESCE(k.sOrt,'') AS city,
                    COALESCE(p.sProjekt,b.sProjekt,'') AS projectTitle,
                    r.dzRechnungsdatum AS issueDate,
                    r.ZahlungsZiel AS dueDate,
                    r.dzCalcLeistungserbringungVon AS serviceFrom,
                    r.dzCalcLeistungserbringungBis AS serviceTo,
                    r.bIstAbschlag AS isPartial,
                    r.bIstSchlussrechnung AS isFinal,
                    r.cUmsatzNetto AS originalNet,
                    COALESCE(r.cForderungBrutto,r.cOffenerPostenBrutto) AS originalGross,
                    r.cOffenerPostenBrutto AS openGross,
                    COALESCE(r.Mahnstufe,0) AS dunningLevel,
                    r.LetzteMahnung AS lastDunning,
                    r.dzMahnsperre AS dunningBlockedUntil,
                    COALESCE(calc.fCalcMwStSatz,0) AS vatRate,
                    COALESCE(b.sAutor,'') AS worker
                FROM dbo.[Bücher] b
                INNER JOIN dbo.Rechnung r ON r.gBuchID=b.gID
                LEFT JOIN dbo.Projekte p ON p.ProjektIndex=b.ProjektIndex
                LEFT JOIN WinWorker_Adressen_Standard.dbo.Kunden k ON k.StammIndex=b.KundenIndex
                OUTER APPLY (
                    SELECT TOP 1 bk.fCalcMwStSatz
                    FROM dbo.[Bücher Kalkulation] bk
                    WHERE bk.gBuchID=b.gID
                    ORDER BY bk.Backup_BuchIndex DESC
                ) calc
                WHERE b.Buchart=7
                  AND b.ErsterAusdruck>CONVERT(datetime,'18000101',112)
                  AND b.Storno=0
                  AND r.IstRechnungBeglichen=0
                  AND r.cOffenerPostenBrutto>0.005
                ORDER BY r.dzRechnungsdatum,b.sBuchNummer
            """)
            columns = [x[0] for x in cur.description]
            result = []
            for row in cur.fetchall():
                item = dict(zip(columns, row))
                for key in ("issueDate", "dueDate", "serviceFrom", "serviceTo", "lastDunning", "dunningBlockedUntil"):
                    value = item.get(key)
                    item[key] = value.date().isoformat() if hasattr(value, "date") else str(value or "")[:10]
                for key in ("originalNet", "originalGross", "openGross", "vatRate"):
                    item[key] = str(item.get(key) or 0)
                result.append(item)
            return result
        finally:
            con.close()

    def ww_project_history(project_index):
        if not callable(sql_connection):
            raise RuntimeError("WinWorker-Verbindung ist nicht verfügbar.")
        con = sql_connection()
        try:
            cur = con.cursor()
            cur.execute("""
                WITH invoice_history AS (
                    SELECT
                        CONVERT(varchar(36), b.gID) AS sourceId,
                        b.sBuchNummer AS invoiceNumber,
                        b.ProjektIndex AS projectIndex,
                        COALESCE(p.sProjektNummer,b.sProjektNummer,'') AS projectNumber,
                        b.KundenIndex AS customerIndex,
                        COALESCE(k.sFirma,'') AS customerCompany,
                        LTRIM(RTRIM(COALESCE(k.sVorname,'') + ' ' + COALESCE(k.sName,''))) AS customerName,
                        COALESCE(b.sKunde,'') AS customerRaw,
                        COALESCE(k.sStrasse,'') AS street,
                        COALESCE(k.sPLZ,'') AS postalCode,
                        COALESCE(k.sOrt,'') AS city,
                        COALESCE(p.sProjekt,b.sProjekt,'') AS projectTitle,
                        r.dzRechnungsdatum AS issueDate,
                        r.ZahlungsZiel AS dueDate,
                        r.dzCalcLeistungserbringungVon AS serviceFrom,
                        r.dzCalcLeistungserbringungBis AS serviceTo,
                        r.bIstAbschlag AS isPartial,
                        r.bIstSchlussrechnung AS isFinal,
                        r.cUmsatzNetto AS originalNet,
                        COALESCE(r.cForderungBrutto,r.cOffenerPostenBrutto,0) AS originalGross,
                        COALESCE(r.cOffenerPostenBrutto,0) AS openGross,
                        r.cSummeZahlungen AS paidGross,
                        CASE WHEN r.cSummeZahlungen IS NULL THEN 0 ELSE 1 END AS paidGrossAvailable,
                        COALESCE(
                          NULLIF(r.dzBeglichen,CONVERT(datetime,'18000101',112)),
                          NULLIF(r.dzValutaLetzteZahlung,CONVERT(datetime,'18000101',112)),
                          NULLIF(r.dzValutaErsteZahlung,CONVERT(datetime,'18000101',112))
                        ) AS paymentDate,
                        COALESCE(r.Mahnstufe,0) AS dunningLevel,
                        r.LetzteMahnung AS lastDunning,
                        r.dzMahnsperre AS dunningBlockedUntil,
                        COALESCE(calc.fCalcMwStSatz,0) AS vatRate,
                        COALESCE(b.sAutor,'') AS worker,
                        ROW_NUMBER() OVER (
                          PARTITION BY b.sBuchNummer
                          ORDER BY COALESCE(b.Geändert,b.dzInhaltGeaendert,b.dzDocDatum,b.Aufgenommen) DESC,b.gID DESC
                        ) AS rowNo
                    FROM dbo.[Bücher] b
                    INNER JOIN dbo.Rechnung r ON r.gBuchID=b.gID
                    LEFT JOIN dbo.Projekte p ON p.ProjektIndex=b.ProjektIndex
                    LEFT JOIN WinWorker_Adressen_Standard.dbo.Kunden k ON k.StammIndex=b.KundenIndex
                    OUTER APPLY (
                        SELECT TOP 1 bk.fCalcMwStSatz
                        FROM dbo.[Bücher Kalkulation] bk
                        WHERE bk.gBuchID=b.gID
                        ORDER BY bk.Backup_BuchIndex DESC
                    ) calc
                    WHERE b.Buchart=7
                      AND b.ProjektIndex=?
                      AND b.ErsterAusdruck>CONVERT(datetime,'18000101',112)
                      AND b.Storno=0
                      AND r.cUmsatzNetto IS NOT NULL
                )
                SELECT * FROM invoice_history WHERE rowNo=1
                ORDER BY issueDate,invoiceNumber
            """, int(project_index))
            columns = [x[0] for x in cur.description]
            result = []
            for row in cur.fetchall():
                item = dict(zip(columns, row))
                item.pop("rowNo", None)
                for key in (
                    "issueDate", "dueDate", "serviceFrom", "serviceTo", "paymentDate",
                    "lastDunning", "dunningBlockedUntil",
                ):
                    value = item.get(key)
                    item[key] = value.date().isoformat() if hasattr(value, "date") else str(value or "")[:10]
                for key in ("originalNet", "originalGross", "openGross", "paidGross", "vatRate"):
                    item[key] = str(item.get(key) or 0)
                result.append(item)
            return result
        finally:
            con.close()

    def ww_invoice_numbers(issue_date):
        """Read the shared monthly number range directly from WinWorker."""
        if not callable(sql_connection):
            if app.testing:
                return []
            raise RuntimeError("WinWorker-Verbindung ist für den Rechnungsnummern-Abgleich nicht verfügbar.")
        prefix = date.fromisoformat(str(issue_date)[:10]).strftime("%Y%m")
        con = sql_connection()
        try:
            cur = con.cursor()
            cur.execute("""
                SELECT DISTINCT LTRIM(RTRIM(COALESCE(b.sBuchNummer,'')))
                FROM dbo.[Bücher] b
                WHERE b.Buchart=7
                  AND b.Storno=0
                  AND b.ErsterAusdruck>CONVERT(datetime,'18000101',112)
                  AND b.sBuchNummer LIKE ?
            """, prefix + "%")
            return [str(row[0] or "").strip() for row in cur.fetchall() if str(row[0] or "").strip()]
        finally:
            con.close()

    def ww_invoice_revenue_rows(year):
        """Read every issued, non-cancelled WW invoice in the requested year."""
        if not callable(sql_connection):
            if app.testing:
                return []
            raise RuntimeError("WinWorker-Verbindung ist für den Umsatzabgleich nicht verfügbar.")
        year = int(year)
        con = sql_connection()
        try:
            cur = con.cursor()
            cur.execute("""
                WITH InvoiceRows AS (
                    SELECT
                        LTRIM(RTRIM(COALESCE(b.sBuchNummer,''))) AS invoiceNumber,
                        r.cUmsatzNetto AS netRevenue,
                        COALESCE(r.dzRechnungsdatum,b.dzDocDatum,b.Geändert,b.dzInhaltGeaendert,b.Aufgenommen) AS issueDate,
                        COALESCE(b.Geändert,b.dzInhaltGeaendert,b.dzDocDatum,b.Aufgenommen) AS versionDate,
                        b.gID
                    FROM dbo.[Bücher] b
                    INNER JOIN dbo.Rechnung r ON r.gBuchID=b.gID
                    WHERE b.Storno=0
                      AND b.ErsterAusdruck>CONVERT(datetime,'18000101',112)
                      AND NULLIF(LTRIM(RTRIM(COALESCE(b.sBuchNummer,''))),'') IS NOT NULL
                      AND r.cUmsatzNetto IS NOT NULL
                ), LatestPerNumber AS (
                    SELECT *, ROW_NUMBER() OVER (
                        PARTITION BY invoiceNumber ORDER BY versionDate DESC,gID DESC
                    ) AS rowNo
                    FROM InvoiceRows
                )
                SELECT invoiceNumber,netRevenue,issueDate
                FROM LatestPerNumber
                WHERE rowNo=1 AND YEAR(issueDate)=?
                ORDER BY issueDate,invoiceNumber
            """, year)
            columns = [item[0] for item in cur.description]
            result = []
            for values in cur.fetchall():
                row = dict(zip(columns, values))
                issue_date = row.get("issueDate")
                result.append({
                    "invoiceNumber": str(row.get("invoiceNumber") or "").strip(),
                    "issueDate": issue_date.date().isoformat() if hasattr(issue_date, "date") else str(issue_date or "")[:10],
                    "netRevenue": float(row.get("netRevenue") or 0),
                    "source": "WW",
                })
            return result
        finally:
            con.close()

    def combined_company_revenue_year(year):
        year = int(year)
        return _combined_revenue_summary(
            [*store.issued_revenue_rows(year), *ww_invoice_revenue_rows(year)], year
        )

    ns["combined_outgoing_revenue_year"] = combined_company_revenue_year

    def sync_from_ww():
        return store.sync_ww_open_items(ww_open_items())

    ns["kristine_sync_outgoing_ww"] = sync_from_ww

    def sync_project_history(project):
        if not project or not callable(sql_connection):
            return {"imported": 0, "skipped": 0}
        return store.sync_ww_project_history(ww_project_history(int(project.get("projectIndex") or 0)))

    ns["kristine_sync_outgoing_project_history"] = sync_project_history

    def sync_is_due(minutes=5):
        last = store.last_ww_sync().get("at")
        if not last:
            return True
        try:
            return datetime.now() - datetime.fromisoformat(last) >= timedelta(minutes=minutes)
        except ValueError:
            return True

    @app.get("/outgoing/invoices")
    def outgoing_page():
        return OUTGOING_PAGE

    @app.get("/outgoing/open-items")
    def outgoing_open_items_page():
        return DEBTOR_OP_PAGE

    @app.get("/api/outgoing/op-adjustments")
    def outgoing_op_adjustments_get():
        try:
            return jsonify(ok=True,items=store.list_op_adjustments())
        except Exception as exc:
            return _json_error(jsonify,exc)

    @app.post("/api/outgoing/op-adjustments")
    def outgoing_op_adjustments_post():
        try:
            from urllib.parse import urlsplit
            if urlsplit(request.headers.get('Origin','')).netloc != request.host:
                return jsonify(ok=False,error='Bitte die OP-Liste neu laden.'),403
            body=request.get_json(silent=True) or {}
            if body.get('reverseId'):
                return jsonify(ok=True,**store.reverse_op_adjustment(body['reverseId'],body))
            return jsonify(ok=True,**store.add_op_adjustment(body.get('invoiceId'),body))
        except Exception as exc:
            return _json_error(jsonify,exc)

    @app.get("/api/outgoing/open-items")
    def outgoing_open_items_get():
        try:
            synced = None
            if request.args.get("sync") == "1" and callable(sql_connection) and sync_is_due():
                synced = sync_from_ww()
            items = store.debtor_open_items(request.args.get("asOf"))
            total = round(sum(float(x["openGross"]) for x in items), 2)
            overdue = round(sum(float(x["openGross"]) for x in items if x["isOverdue"]), 2)
            return jsonify({
                "ok": True, "items": items, "totalOpen": total, "totalOverdue": overdue,
                "forecast": store.debtor_forecast(items),
                "customerCount": len({x["customerKey"] for x in items}), "lastWwSync": store.last_ww_sync(),
                "sync": synced,
            })
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.get("/api/outgoing/project-search")
    def outgoing_project_search():
        try:
            query = str(request.args.get("q") or "").strip()
            if len(query) < 2:
                return jsonify({"ok": True, "projects": []})
            if not callable(search_projects):
                raise RuntimeError("WinWorker-Projektsuche ist nicht verfügbar.")
            terms = terms_fn(query) if callable(terms_fn) else [x for x in query.split() if x]
            return jsonify({"ok": True, "projects": search_projects(terms, include_metrics=False, limit=40)})
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.get("/api/outgoing/customer-search")
    def outgoing_customer_search():
        """Search the WinWorker customer master for a sale without a project."""
        try:
            query = str(request.args.get("q") or "").strip()
            if len(query) < 2:
                return jsonify({"ok": True, "customers": []})
            if not callable(search_customers):
                raise RuntimeError("WinWorker-Kundensuche ist nicht verfügbar.")
            customers = []
            for row in search_customers(query, 25) or []:
                row = row if isinstance(row, dict) else {}
                display_name = str(row.get("name") or "").strip()
                person = str(row.get("person") or "").strip()
                company = display_name if display_name and display_name.casefold() != person.casefold() else ""
                first_name = str(row.get("firstName") or "").strip()
                last_name = str(row.get("lastName") or "").strip()
                if not (first_name or last_name) and person:
                    first_name, separator, last_name = person.rpartition(" ")
                    if not separator:
                        first_name, last_name = "", person
                customers.append({
                    "customerIndex": row.get("customerIndex") or row.get("addressId"),
                    "customerNumber": str(row.get("customerNumber") or "").strip(),
                    "company": company,
                    "name": person if person else ("" if company else display_name),
                    "firstName": first_name,
                    "lastName": last_name,
                    "street": str(row.get("street") or "").strip(),
                    "postalCode": str(row.get("postalCode") or "").strip(),
                    "city": str(row.get("city") or "").strip(),
                    "country": str(row.get("country") or "Österreich").strip(),
                    "customerUid": str(row.get("vatId") or row.get("customerUid") or "").strip(),
                    "email": store.customer_email(row.get("customerIndex") or row.get("addressId")),
                    "address": str(row.get("address") or "").strip(),
                })
            return jsonify({"ok": True, "customers": customers})
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.get("/api/outgoing/settings")
    def outgoing_settings_get():
        tax_modes = {
            key: {**value, "rate": float(value["rate"])}
            for key, value in TAX_MODES.items()
        }
        return jsonify({"ok": True, "settings": store.settings(), "taxModes": tax_modes})

    @app.get("/api/outgoing/line-catalog")
    def outgoing_line_catalog():
        """Read-only choices for the invoice editor from KRISTINE master data."""
        if not callable(kristine_api_request):
            return jsonify({"ok": True, "employees": [], "materials": [], "orderPositions": [], "orderNumber": ""})
        try:
            employee_payload = kristine_api_request("/admin/api/employees") or {}
            material_payload = kristine_api_request("/admin/api/materials?mode=regie&activeOnly=1&limit=5000") or {}
            material_markup = 80.0
            billing_rate = float(employee_payload.get("currentBillingRate") or 75)
            run_id = str(request.args.get("run") or "").strip()
            pricing_run = {}
            if run_id.isdigit():
                pricing_run = store.run(int(run_id))
                material_markup = float(pricing_run.get("material_markup_percent") or material_markup)
                billing_rate = float(pricing_run.get("billing_rate") or billing_rate)
            project_number = str(request.args.get("project") or "").strip()
            order_positions = []
            order_number = ""
            if project_number.isdigit() and len(project_number) <= 12:
                try:
                    offer_payload = kristine_api_request(f"/admin/api/job/{project_number}/offer-draft") or {}
                    offer_draft = offer_payload.get("draft") or {}
                    measurement = offer_draft.get("measurement") or {}
                    if not run_id.isdigit() and measurement.get("materialMarkupPct") is not None:
                        material_markup = float(measurement.get("materialMarkupPct"))
                    order_positions, order_number = _offer_order_positions(offer_payload)
                except Exception:
                    pass
                if not order_positions:
                    try:
                        calculation_payload = kristine_api_request(
                            f"/admin/api/job/{project_number}/order-calculation"
                        ) or {}
                        line_payload = kristine_api_request(
                            f"/admin/api/job/{project_number}/order-lines-v2"
                        ) or {}
                        order_positions, order_number = _winworker_order_positions(
                            calculation_payload, line_payload
                        )
                    except Exception:
                        pass
                if not order_positions:
                    order_positions, order_number = _cached_order_pdf_positions(
                        order_pdf_root, project_number
                    )
                if not order_positions and callable(project_document_catalog):
                    try:
                        project_index = int(pricing_run.get("project_index") or 0)
                        if not project_index and callable(search_projects):
                            terms = terms_fn(project_number) if callable(terms_fn) else [project_number]
                            exact = [
                                row for row in search_projects(terms, include_metrics=False, limit=20)
                                if str(row.get("projectNumber") or "").strip() == project_number
                            ]
                            if len(exact) == 1:
                                project_index = int(exact[0].get("projectIndex") or 0)
                        if project_index:
                            order_positions, order_number = _winworker_project_pdf_positions(
                                project_document_catalog(project_index)
                            )
                    except Exception:
                        pass
            try:
                recorded_hours_net = project_recorded_hours_net(project_number)
            except Exception:
                recorded_hours_net = 0.0
            excluded_roles = ("büro", "buero", "verwaltung", "buchhaltung", "assistenz", "geschäftsleitung", "geschaeftsleitung")
            employees = []
            employee_aliases = {
                "Cathrin Grabherr": ["Cathrin Anna Grabherr", "Anna Cathrin Grabherr"],
                "Manuel Faes": ["Mandi Faes"],
                "Edmund Mock": ["Edi Mock"],
            }
            for row in employee_payload.get("employees") or []:
                if row.get("active") is False:
                    continue
                role = str(row.get("role") or "").strip().lower()
                if any(term in role for term in excluded_roles):
                    continue
                name = str(row.get("name") or row.get("employeeName") or "").strip()
                if not name:
                    continue
                employees.append({"name": name, "aliases": employee_aliases.get(name, []), "unit": "Std.", "unitPrice": billing_rate})
            materials = []
            for row in material_payload.get("materials") or []:
                if row.get("active") is False or row.get("regieItem") is False:
                    continue
                name = str(row.get("product") or row.get("productLine") or row.get("materialId") or "").strip()
                if not name:
                    continue
                details = [str(row.get(key) or "").strip() for key in ("manufacturer", "productLine", "colorNumber", "colorName")]
                package = str(row.get("containerSize") or "").strip()
                if package and package not in {"1", "1.0", "1,0"}:
                    details.append(f"{package} {str(row.get('unit') or '').strip()}".strip())
                manufacturer = str(row.get("manufacturer") or "").lower()
                is_little_greene = "little greene" in manufacturer
                if is_little_greene:
                    unit_label = re.sub(r"(?<=\d)(?=[A-Za-z])", " ", str(row.get("unit") or "").strip()).replace(".", ",")
                    if unit_label:
                        details.append(unit_label)
                details = [value for value in details if value and value.casefold() not in name.casefold()]
                label = " · ".join([name, *[value for value in details if value]])
                retail_net = _lg_retail_net_price(name, row.get("unit"), row.get("containerSize")) if is_little_greene else 0
                maintained_retail_net = float(row.get("salePrice") or 0)
                purchase_price = float(row.get("purchasePrice") or 0)
                calculated_price = round(purchase_price * (1 + material_markup / 100), 2)
                unit_price = maintained_retail_net if is_little_greene and maintained_retail_net else (retail_net or calculated_price)
                materials.append({
                    "name": label,
                    "sourceName": name,
                    "unit": str(row.get("unit") or "Stk").strip() or "Stk",
                    "unitPrice": float(unit_price),
                    "purchasePrice": purchase_price,
                    "sizeKey": _lg_size_key(row.get("unit"), row.get("containerSize")),
                })
            five_l_prices = {
                _lg_price_key(item["sourceName"]): float(item["unitPrice"])
                for item in materials
                if item.get("sizeKey") == "5l" and float(item.get("unitPrice") or 0) > 0
            }
            for item in materials:
                if item.get("sizeKey") == "10l" and float(item.get("unitPrice") or 0) <= 0:
                    five_l_price = five_l_prices.get(_lg_price_key(item["sourceName"]), 0.0)
                    if five_l_price:
                        item["unitPrice"] = _ten_l_fallback_price(five_l_price)
                item.pop("sizeKey", None)
            employees.sort(key=lambda item: item["name"].casefold())
            materials.sort(key=lambda item: item["name"].casefold())
            return jsonify({
                "ok": True, "employees": employees, "materials": materials,
                "materialMarkup": material_markup, "billingRate": billing_rate,
                "recordedHoursNet": recorded_hours_net,
                "orderPositions": order_positions, "orderNumber": order_number,
            })
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.put("/api/outgoing/settings")
    def outgoing_settings_put():
        try:
            return jsonify({"ok": True, "settings": store.update_settings(request.get_json(silent=True) or {})})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.put("/api/outgoing/runs/<int:run_id>/pricing")
    def outgoing_run_pricing_put(run_id):
        try:
            return jsonify({"ok": True, "run": store.update_run_pricing(run_id, request.get_json(silent=True) or {})})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.post("/api/outgoing/sync-ww")
    def outgoing_sync_ww():
        try:
            result = sync_from_ww()
            return jsonify({"ok": True, **result})
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.post("/api/outgoing/projects/<int:project_index>/sync-history")
    def outgoing_project_history_sync(project_index):
        try:
            result = store.sync_ww_project_history(ww_project_history(project_index))
            return jsonify({"ok": True, **result})
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    def project_billing_summary(project):
        project_index = int(project.get("projectIndex") or 0)
        run_details = [store.run(row["id"]) for row in store.runs(project_index)]
        material_catalog = []
        try:
            material_payload = kristine_api_request("/admin/api/materials?mode=regie&activeOnly=1&limit=5000") or {}
            for item in material_payload.get("materials") or []:
                name = str(item.get("name") or item.get("displayName") or "").strip()
                if name:
                    material_catalog.append((_lg_price_key(name), float(item.get("purchasePrice") or 0)))
        except Exception:
            material_catalog = []

        def purchase_price_for(description):
            key = _lg_price_key(description)
            exact = next((price for name, price in material_catalog if name == key), None)
            if exact is not None:
                return exact
            candidates = [(len(name), price) for name, price in material_catalog if name and (key.startswith(name) or name.startswith(key))]
            return max(candidates, default=(0, 0))[1]

        invoices = []
        payments = []
        run_summaries = []
        material_purchase = 0.0
        material_revenue = 0.0
        material_missing_prices = 0
        for run in run_details:
            run_payments = []
            for payment in run.get("payments") or []:
                row = {
                    "id": int(payment.get("id") or 0),
                    "invoiceId": int(payment["invoiceId"]) if payment.get("invoiceId") is not None else None,
                    "paymentDate": str(payment.get("paymentDate") or "")[:10],
                    "net": round(float(payment.get("net") or 0), 2),
                    "vat": round(float(payment.get("vat") or 0), 2),
                    "gross": round(float(payment.get("gross") or 0), 2),
                    "source": "WW" if str(payment.get("source") or "").upper() == "WW" else "KRISTINE",
                }
                run_payments.append(row)
                payments.append(row)
            paid_by_invoice = {}
            for payment in run_payments:
                invoice_id = payment.get("invoiceId")
                if invoice_id is not None:
                    paid_by_invoice[invoice_id] = round(
                        paid_by_invoice.get(invoice_id, 0) + payment["gross"], 2
                    )
            run_invoices = []
            for invoice in run.get("invoices") or []:
                status = str(invoice.get("status") or "draft").lower()
                if status == "cancelled":
                    continue
                invoice_id = int(invoice.get("id") or 0)
                gross = round(float(invoice.get("increment_gross") or 0), 2)
                paid_gross = round(paid_by_invoice.get(invoice_id, 0), 2)
                kind = str(invoice.get("kind") or "RE").upper()
                if kind not in {"TR", "SR", "RE", "GS", "ST"}:
                    kind = "RE"
                row = {
                    "id": invoice_id,
                    "runId": int(run.get("id") or 0),
                    "invoiceNumber": str(invoice.get("invoice_number") or ""),
                    "status": status,
                    "kind": kind,
                    "issueDate": str(invoice.get("issue_date") or "")[:10],
                    "dueDate": str(invoice.get("due_date") or "")[:10],
                    "net": round(float(invoice.get("increment_net") or 0), 2),
                    **({"regieNet": invoice["regieNet"]} if invoice.get("regieNet") is not None else {}),
                    "vat": round(float(invoice.get("increment_vat") or 0), 2),
                    "gross": gross,
                    "paidGross": paid_gross,
                    "openGross": round(max(0, gross - paid_gross), 2) if status == "issued" else 0,
                    "source": "WW" if str(invoice.get("source") or "").upper() == "WW" else "KRISTINE",
                    "sourceId": str(invoice.get("source_id") or invoice.get("sourceId") or ""),
                }
                run_invoices.append(row)
                invoices.append(row)
            latest_charge = next((invoice for invoice in reversed(run.get("invoices") or [])
                                  if str(invoice.get("status") or "") == "issued"
                                  and str(invoice.get("kind") or "").upper() in {"TR", "SR", "RE"}), None)
            if latest_charge:
                in_material = False
                invoice_discount = max(0.0, min(100.0, float(latest_charge.get("discount_percent") or 0)))
                for line in latest_charge.get("lines") or []:
                    unit = str(line.get("unit") or "").strip().upper()
                    description = str(line.get("description") or "").strip()
                    if unit in {"TAG", "ARBEIT", "BAUTEIL"}:
                        in_material = False
                        continue
                    if unit == "MATERIAL":
                        in_material = True
                        continue
                    if unit == "SUMME":
                        in_material = False
                        continue
                    if unit in {"STD", "STD.", "H", "H."}:
                        continue
                    if not in_material and "material" not in description.casefold():
                        continue
                    quantity = max(0.0, float(line.get("quantity") or 0))
                    line_net = max(0.0, float(line.get("net") or 0))
                    material_revenue += line_net * (1 - invoice_discount / 100)
                    purchase_price = purchase_price_for(description)
                    if purchase_price > 0:
                        material_purchase += quantity * purchase_price
                    elif quantity > 0:
                        material_missing_prices += 1
            issued_invoices = [row for row in run_invoices if row["status"] == "issued"]
            run_summaries.append({
                "id": int(run.get("id") or 0),
                "label": str(run.get("label") or "Rechnungslauf"),
                "status": "closed" if str(run.get("status") or "") == "closed" else "open",
                "billedNet": round(sum(row["net"] for row in issued_invoices), 2),
                "billedGross": round(sum(row["gross"] for row in issued_invoices), 2),
                "paidGross": round(sum(row["gross"] for row in run_payments), 2),
                "openGross": round(max(0, float(run.get("currentOpen") or 0)), 2),
            })
        invoices.sort(key=lambda row: (row["issueDate"], row["id"]))
        payments.sort(key=lambda row: (row["paymentDate"], row["id"]))
        issued_invoices = [row for row in invoices if row["status"] == "issued"]
        draft_invoices = [row for row in invoices if row["status"] == "draft"]
        billed_net = round(sum(row["net"] for row in issued_invoices), 2)
        recorded_hours_net = project_recorded_hours_net(project.get("projectNumber"))
        material_purchase = round(material_purchase, 2)
        material_revenue = round(material_revenue, 2)
        return {
            "found": True,
            "projectNumber": str(project.get("projectNumber") or ""),
            "projectIndex": project_index,
            "summary": {
                "invoiceCount": len(issued_invoices),
                "draftCount": len(draft_invoices),
                "documentCount": len(invoices),
                "draftNet": round(sum(row["net"] for row in draft_invoices), 2),
                "draftGross": round(sum(row["gross"] for row in draft_invoices), 2),
                "billedNet": billed_net,
                "billedGross": round(sum(row["gross"] for row in issued_invoices), 2),
                "paidGross": round(sum(row["gross"] for row in payments), 2),
                "openGross": round(sum(row["openGross"] for row in run_summaries), 2),
                "recordedHoursNet": recorded_hours_net,
                "materialPurchase": material_purchase,
                "materialRevenueNet": material_revenue,
                "materialProfit": round(material_revenue - material_purchase, 2),
                "netPerRecordedHour": round(billed_net / recorded_hours_net, 2) if recorded_hours_net else 0,
                "materialMissingPrices": material_missing_prices,
            },
            "invoices": invoices,
            "payments": payments,
            "runs": run_summaries,
        }

    def project_regie_reports(project):
        """Read WinWorker Rapport + Rapport_Positionen without requiring PDF exports."""
        if not callable(sql_connection):
            raise RuntimeError("WinWorker-Rapportquelle ist nicht verfügbar.")
        project_index = int(project.get("projectIndex") or 0)
        connection = sql_connection("WinWorker_Projekte_Standard")
        try:
            cursor = connection.cursor()
            rows = cursor.execute("""
                SELECT
                    CONVERT(varchar(36), r.gID) AS RapportId,
                    r.sName AS RapportName,
                    r.sBlattNr AS SheetNumber,
                    r.dzDatum AS ReportDate,
                    r.dzGeaendert AS ChangedAt,
                    r.eStatus AS RapportStatus,
                    r.sRtfTaetigkeit AS ActivityRtf,
                    r.sBemerkung AS RapportNote,
                    r.dMaterialpauschalevH AS MaterialFlatPercent,
                    CONVERT(varchar(36), r.gAbgerechnetBuchID) AS BilledDocumentId,
                    r.lAbgerechnetBuchart AS BilledDocumentType,
                    CONVERT(varchar(36), rp.gID) AS PositionId,
                    rp.eTyp AS PositionType,
                    rp.sBezeichnung AS Description,
                    rp.sEinheit AS UnitName,
                    rp.dMenge AS Quantity,
                    rp.cEP AS UnitPrice,
                    rp.cGP AS LineTotal,
                    rp.cSK AS PurchaseUnitPrice,
                    rp.dZuschlagvH AS MarkupPercent,
                    rp.lMaterialIndex AS MaterialIndex,
                    rp.lMitarbeiterIndex AS EmployeeIndex,
                    rp.dzStart AS StartsAt,
                    rp.dzEnde AS EndsAt,
                    rp.sBemerkung AS PositionNote,
                    le.sVorname AS EmployeeFirstName,
                    le.sName AS EmployeeLastName,
                    le.sMANr AS EmployeeNumber
                FROM dbo.Rapport AS r
                LEFT JOIN dbo.Rapport_Positionen AS rp ON rp.gRapportID = r.gID
                LEFT JOIN WinWorker_Personal_Standard.dbo.LohnEmpfaenger AS le
                    ON le.StammIndex = rp.lMitarbeiterIndex
                WHERE r.lProjektIndex = ?
                ORDER BY r.dzDatum, r.sBlattNr, rp.dzAufgenommen, rp.gID
            """, project_index).fetchall()
            columns = [column[0] for column in cursor.description]
        finally:
            connection.close()

        def as_number(value):
            try:
                return float(value or 0)
            except (TypeError, ValueError):
                return 0.0

        def as_date(value):
            if value is None:
                return ""
            if hasattr(value, "date"):
                return value.date().isoformat()
            return str(value)[:10]

        def as_iso(value):
            if value is None:
                return ""
            return value.isoformat() if hasattr(value, "isoformat") else str(value)

        def as_time(value):
            if value is None:
                return ""
            return value.strftime("%H:%M") if hasattr(value, "strftime") else str(value)[11:16]

        reports = {}
        for raw in rows:
            row = dict(zip(columns, raw))
            source_id = str(row.get("RapportId") or "").strip()
            if not source_id:
                continue
            report = reports.get(source_id)
            if report is None:
                name = str(row.get("RapportName") or "").strip()
                sheet = str(row.get("SheetNumber") or "").strip()
                report = {
                    "source": "WW",
                    "sourceId": source_id,
                    "projectNumber": str(project.get("projectNumber") or ""),
                    "projectIndex": project_index,
                    "reportNumber": name or (f"Rapport {sheet}" if sheet else source_id[:8]),
                    "name": name,
                    "sheetNumber": sheet,
                    "reportDate": as_date(row.get("ReportDate")),
                    "changedAt": as_iso(row.get("ChangedAt")),
                    "statusCode": int(row.get("RapportStatus") or 0),
                    "statusLabel": "Versendet" if int(row.get("RapportStatus") or 0) == 2 else "In WinWorker erfasst",
                    "description": _rtf_to_text(row.get("ActivityRtf")),
                    "note": str(row.get("RapportNote") or "").strip(),
                    "materialFlatPercent": round(as_number(row.get("MaterialFlatPercent")), 3),
                    "billedDocumentId": str(row.get("BilledDocumentId") or "").strip(),
                    "billedDocumentType": int(row.get("BilledDocumentType") or 0),
                    "employeeDetails": [],
                    "materials": [],
                    "totalHours": 0.0,
                    "laborCost": 0.0,
                    "materialCost": 0.0,
                    "totalNet": 0.0,
                    "_employees": {},
                }
                reports[source_id] = report
            position_id = str(row.get("PositionId") or "").strip()
            if not position_id:
                continue
            position_type = int(row.get("PositionType") or 0)
            quantity = as_number(row.get("Quantity"))
            unit_price = as_number(row.get("UnitPrice"))
            line_total = as_number(row.get("LineTotal"))
            if position_type == 1:
                employee_index = str(row.get("EmployeeIndex") or "").strip()
                first = str(row.get("EmployeeFirstName") or "").strip()
                last = str(row.get("EmployeeLastName") or "").strip()
                employee_name = " ".join(part for part in (first, last) if part).strip() or f"Mitarbeiter {employee_index or '?'}"
                employee = report["_employees"].get(employee_index)
                if employee is None:
                    employee = {
                        "employeeIndex": int(row.get("EmployeeIndex") or 0),
                        "employeeNumber": str(row.get("EmployeeNumber") or "").strip(),
                        "name": employee_name,
                        "hours": 0.0,
                        "cost": 0.0,
                        "unitPrice": 0.0,
                        "from": "",
                        "to": "",
                    }
                    report["_employees"][employee_index] = employee
                employee["hours"] += quantity
                employee["cost"] += line_total
                employee["unitPrice"] = max(employee["unitPrice"], unit_price)
                start = as_time(row.get("StartsAt"))
                end = as_time(row.get("EndsAt"))
                if start and (not employee["from"] or start < employee["from"]):
                    employee["from"] = start
                if end and end > employee["to"]:
                    employee["to"] = end
                report["totalHours"] += quantity
                report["laborCost"] += line_total
            elif position_type == 2:
                purchase_unit = as_number(row.get("PurchaseUnitPrice"))
                report["materials"].append({
                    "sourceId": position_id,
                    "materialIndex": int(row.get("MaterialIndex") or 0),
                    "name": str(row.get("Description") or "Material").strip() or "Material",
                    "quantity": round(quantity, 3),
                    "unit": str(row.get("UnitName") or "").strip(),
                    "unitPrice": round(unit_price, 3),
                    "cost": round(line_total, 3),
                    "purchaseUnitPrice": round(purchase_unit, 3),
                    "purchaseCost": round(quantity * purchase_unit, 3),
                    "markupPercent": round(as_number(row.get("MarkupPercent")), 3),
                    "note": str(row.get("PositionNote") or "").strip(),
                })
                report["materialCost"] += line_total

        result = []
        for report in reports.values():
            report["employeeDetails"] = list(report.pop("_employees").values())
            for employee in report["employeeDetails"]:
                employee["hours"] = round(employee["hours"], 3)
                employee["cost"] = round(employee["cost"], 3)
                employee["unitPrice"] = round(employee["unitPrice"], 3)
            report["employees"] = ", ".join(employee["name"] for employee in report["employeeDetails"])
            report["totalHours"] = round(report["totalHours"], 3)
            report["laborCost"] = round(report["laborCost"], 3)
            report["materialCost"] = round(report["materialCost"], 3)
            report["materialTotal"] = report["materialCost"]
            report["totalNet"] = round(report["laborCost"] + report["materialCost"], 3)
            result.append(report)
        return result

    # The nightly Tower snapshot reuses the exact same WinWorker sources as the
    # Baustelle view. Keeping these helpers here prevents a second calculation
    # implementation from drifting away from the reviewed project calculation.
    ns["kristine_outgoing_project_by_number"] = project_by_number
    ns["kristine_project_recorded_hours_net"] = project_recorded_hours_net
    ns["kristine_project_regie_reports"] = project_regie_reports

    from brain_invoice_context import install as install_invoice_context
    install_invoice_context(app, store, kristine_api_request, project_by_number, project_regie_reports, ww_hours_source)

    def billing_response(payload, status=200):
        response = make_response(jsonify(payload), status)
        origin = str(request.headers.get("Origin") or "")
        if origin == "https://protokoll.krista.at":
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
            response.headers["Access-Control-Allow-Methods"] = "POST, OPTIONS"
            response.headers["Access-Control-Allow-Headers"] = "X-Krista-Token, X-Krista-Brain-Permit, Content-Type"
            response.headers["Access-Control-Allow-Private-Network"] = "true"
            response.headers["Access-Control-Max-Age"] = "600"
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.route("/api/outgoing/project-billing", methods=["POST", "OPTIONS"])
    def outgoing_project_billing():
        if request.method == "OPTIONS":
            return billing_response({}, 204)
        try:
            origin = str(request.headers.get("Origin") or "")
            if origin:
                if origin != "https://protokoll.krista.at":
                    return billing_response({"ok": False, "error": "Herkunft nicht freigegeben."}, 403)
                expected = str(os.environ.get("KRISTINE_ADMIN_TOKEN") or "")
                supplied = str(request.headers.get("X-Krista-Token") or "")
                if not expected:
                    return billing_response({"ok": False, "error": "Brain-Verbindung ist nicht freigegeben."}, 503)
                if not request.environ.get("kristine.brain_permit_ok") and not hmac.compare_digest(supplied, expected):
                    return billing_response({"ok": False, "error": "Brain-Verbindung nicht autorisiert."}, 403)
            data = request.get_json(silent=True) or {}
            project_number = str(data.get("projectNumber") or "").strip()
            if not project_number or not project_number.isdigit() or len(project_number) > 12:
                return billing_response({"ok": False, "error": "Ungültige Baustellennummer."}, 400)
            if not callable(search_projects):
                raise RuntimeError("WinWorker-Projektsuche ist nicht verfügbar.")
            terms = terms_fn(project_number) if callable(terms_fn) else [project_number]
            matches = [
                row for row in search_projects(terms, include_metrics=False, limit=20)
                if str(row.get("projectNumber") or "").strip() == project_number
            ]
            if not matches:
                return billing_response({"ok": True, "billing": {
                    "found": False, "projectNumber": project_number, "projectIndex": 0,
                    "summary": {"invoiceCount": 0, "billedNet": 0, "billedGross": 0, "paidGross": 0, "openGross": 0},
                    "invoices": [], "payments": [], "runs": [],
                }})
            if len(matches) > 1:
                return billing_response({"ok": False, "error": "Baustellennummer ist in WinWorker nicht eindeutig."}, 409)
            project = matches[0]
            if callable(sql_connection):
                store.sync_ww_project_history(ww_project_history(int(project.get("projectIndex") or 0)))
            return billing_response({"ok": True, "billing": project_billing_summary(project)})
        except Exception as exc:
            return billing_response({"ok": False, "error": str(exc)}, 500)

    @app.route("/api/outgoing/project-hours", methods=["POST", "OPTIONS"])
    def outgoing_project_hours():
        if request.method == "OPTIONS":
            return billing_response({}, 204)
        try:
            origin = str(request.headers.get("Origin") or "")
            if origin:
                if origin != "https://protokoll.krista.at":
                    return billing_response({"ok": False, "error": "Herkunft nicht freigegeben."}, 403)
                expected = str(os.environ.get("KRISTINE_ADMIN_TOKEN") or "")
                supplied = str(request.headers.get("X-Krista-Token") or "")
                if not expected:
                    return billing_response({"ok": False, "error": "Brain-Verbindung ist nicht freigegeben."}, 503)
                permit_ok = bool(request.environ.get("kristine.brain_permit_ok"))
                if not permit_ok and not hmac.compare_digest(supplied, expected):
                    return billing_response({"ok": False, "error": "Brain-Verbindung nicht autorisiert."}, 403)
            data = request.get_json(silent=True) or {}
            project_number = str(data.get("projectNumber") or "").strip()
            if not project_number or not project_number.isdigit() or len(project_number) > 12:
                return billing_response({"ok": False, "error": "Ungültige Baustellennummer."}, 400)
            if not callable(search_projects) or not callable(ww_hours_source):
                raise RuntimeError("WinWorker-Stundenquelle ist nicht verfügbar.")
            terms = terms_fn(project_number) if callable(terms_fn) else [project_number]
            matches = [
                row for row in search_projects(terms, include_metrics=False, limit=20)
                if str(row.get("projectNumber") or "").strip() == project_number
            ]
            if not matches:
                return billing_response({"ok": True, "hours": {
                    "found": False, "projectNumber": project_number, "projectIndex": 0,
                    "totalHours": 0, "days": [], "rows": [],
                }})
            if len(matches) > 1:
                return billing_response({"ok": False, "error": "Baustellennummer ist in WinWorker nicht eindeutig."}, 409)
            project = matches[0]
            project_index = int(project.get("projectIndex") or 0)
            by_day = {}
            detail_rows = []
            for row in ww_hours_source([project_index]):
                day = str(row.get("date") or "")[:10]
                if day:
                    net_hours = float(row.get("netHours") or 0)
                    by_day[day] = by_day.get(day, 0) + net_hours
                    detail_rows.append({
                        "date": day,
                        "maIndex": int(row.get("maIndex")) if row.get("maIndex") is not None else None,
                        "finkNumber": str(row.get("finkNumber") or "").strip()[:40],
                        "employeeName": str(row.get("employeeName") or "").strip()[:160],
                        "hours": round(net_hours, 4),
                    })
            days = [{"date": day, "hours": round(hours, 4)} for day, hours in sorted(by_day.items())]
            detail_rows.sort(key=lambda row: (row["date"], row["employeeName"], row["maIndex"] or 0))
            return billing_response({"ok": True, "hours": {
                "found": True,
                "projectNumber": project_number,
                "projectIndex": project_index,
                "totalHours": round(sum(row["hours"] for row in days), 4),
                "days": days,
                "rows": detail_rows,
            }})
        except Exception as exc:
            return billing_response({"ok": False, "error": str(exc)}, 500)

    @app.route("/api/outgoing/project-regie-reports", methods=["POST", "OPTIONS"])
    def outgoing_project_regie_reports():
        if request.method == "OPTIONS":
            return billing_response({}, 204)
        try:
            origin = str(request.headers.get("Origin") or "")
            if origin:
                if origin != "https://protokoll.krista.at":
                    return billing_response({"ok": False, "error": "Herkunft nicht freigegeben."}, 403)
                expected = str(os.environ.get("KRISTINE_ADMIN_TOKEN") or "")
                supplied = str(request.headers.get("X-Krista-Token") or "")
                if not expected:
                    return billing_response({"ok": False, "error": "Brain-Verbindung ist nicht freigegeben."}, 503)
                if not request.environ.get("kristine.brain_permit_ok") and not hmac.compare_digest(supplied, expected):
                    return billing_response({"ok": False, "error": "Brain-Verbindung nicht autorisiert."}, 403)
            data = request.get_json(silent=True) or {}
            project_number = str(data.get("projectNumber") or "").strip()
            if not project_number or not project_number.isdigit() or len(project_number) > 12:
                return billing_response({"ok": False, "error": "Ungültige Baustellennummer."}, 400)
            if not callable(search_projects):
                raise RuntimeError("WinWorker-Projektsuche ist nicht verfügbar.")
            terms = terms_fn(project_number) if callable(terms_fn) else [project_number]
            matches = [
                row for row in search_projects(terms, include_metrics=False, limit=20)
                if str(row.get("projectNumber") or "").strip() == project_number
            ]
            if not matches:
                return billing_response({"ok": True, "projectNumber": project_number, "reports": [], "count": 0})
            if len(matches) > 1:
                return billing_response({"ok": False, "error": "Baustellennummer ist in WinWorker nicht eindeutig."}, 409)
            reports = project_regie_reports(matches[0])
            return billing_response({
                "ok": True,
                "projectNumber": project_number,
                "projectIndex": int(matches[0].get("projectIndex") or 0),
                "reports": reports,
                "count": len(reports),
            })
        except Exception as exc:
            return billing_response({"ok": False, "error": str(exc)}, 500)

    @app.get("/api/outgoing/runs")
    def outgoing_runs_get():
        try:
            return jsonify({"ok": True, "runs": store.runs(
                request.args.get("projectIndex"), request.args.get("projectNumber")
            )})
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.post("/api/outgoing/runs")
    def outgoing_runs_post():
        try:
            return jsonify({"ok": True, "run": store.create_run(request.get_json(silent=True) or {})})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.get("/api/outgoing/runs/<int:run_id>/service-period")
    def outgoing_service_period(run_id):
        try:
            from brain_service_period import project_service_period
            run = store.run(run_id)
            number = str(run.get("project_number") or "").strip()
            project = project_by_number(number)
            rows = ww_hours_source([int(project["projectIndex"])]) if project and callable(ww_hours_source) else []
            if not callable(kristine_api_request):
                raise RuntimeError("Kristine-Stundenquelle ist nicht verfügbar.")
            bootstrap = kristine_api_request("/kristine/api/bootstrap") or {}
            period = project_service_period(number, rows, bootstrap)
            return jsonify({"ok": True, "period": period})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.get("/api/outgoing/runs/<int:run_id>")
    def outgoing_run_get(run_id):
        try:
            return jsonify({"ok": True, "run": store.run(run_id)})
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.put("/api/outgoing/runs/<int:run_id>/recipient")
    def outgoing_run_recipient_put(run_id):
        try:
            return jsonify({"ok": True, "run": store.update_run_recipient(run_id, request.get_json(silent=True) or {})})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.put("/api/outgoing/runs/<int:run_id>/customer-email")
    def outgoing_run_customer_email_put(run_id):
        try:
            data = request.get_json(silent=True) or {}
            return jsonify({"ok": True, "run": store.update_run_customer_email(run_id, data.get("email"))})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.put("/api/outgoing/projects/<project_number>/billing-address")
    def outgoing_project_billing_address_put(project_number):
        try:
            project_number = str(project_number or "").strip()
            if not project_number.isdigit() or len(project_number) > 12:
                raise ValueError("Ungültige Baustellennummer.")
            if not callable(kristine_api_request):
                raise RuntimeError("KRISTINE-Stammdaten sind nicht verfügbar.")
            current = kristine_api_request(f"/admin/api/job/{project_number}/meta") or {}
            meta = current.get("meta") if isinstance(current.get("meta"), dict) else current
            if not isinstance(meta, dict):
                raise RuntimeError("Baustellen-Stammdaten konnten nicht gelesen werden.")
            patch = _project_billing_address_payload(meta, request.get_json(silent=True) or {})
            result = kristine_api_request(
                f"/admin/api/job/{project_number}/meta", method="PUT", payload=patch
            ) or {}
            updated = result.get("meta") if isinstance(result.get("meta"), dict) else result
            return jsonify({"ok": True, "projectNumber": project_number, "meta": updated})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.get("/api/outgoing/project-mail-recipients")
    def outgoing_project_mail_recipients():
        try:
            recipients = _mail_recipients_for_project(request.args.get("projectNumber"))
            return jsonify({"ok": True, **recipients})
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.post("/api/outgoing/progress-preview")
    def outgoing_progress_preview():
        try:
            data = request.get_json(silent=True) or {}
            return jsonify({"ok": True, "preset": store.progress_preset(data.get("runId"), data.get("proposal"))})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.post("/api/outgoing/regie-preview")
    def outgoing_regie_preview():
        try:
            data = request.get_json(silent=True) or {}
            return jsonify({"ok": True, "preset": store.regie_preset(data.get("runId"), data)})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.post("/api/outgoing/invoices")
    def outgoing_invoice_post():
        try:
            return jsonify({"ok": True, "invoice": store.save_draft(request.get_json(silent=True) or {})})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.put("/api/outgoing/invoices/<int:invoice_id>")
    def outgoing_invoice_put(invoice_id):
        try:
            return jsonify({"ok": True, "invoice": store.save_draft(request.get_json(silent=True) or {}, invoice_id)})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.delete("/api/outgoing/invoices/<int:invoice_id>")
    def outgoing_invoice_delete(invoice_id):
        try:
            return jsonify({"ok": True, **store.delete_draft(invoice_id)})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.post("/api/outgoing/invoices/<int:invoice_id>/copy")
    def outgoing_invoice_copy(invoice_id):
        try:
            data = request.get_json(silent=True) or {}
            source = store.invoice(invoice_id)
            if source.get("kind") == "TR":
                result = store.copy_partial_invoice_as_next_draft(
                    invoice_id, date.today().isoformat(), data.get("replaceDraftId")
                )
            else:
                result = store.copy_invoice_as_new_draft(invoice_id, date.today().isoformat())
            return jsonify({"ok": True, **result})
        except Exception as exc:
            return _json_error(jsonify, exc)

    def pdf_path_for(invoice):
        issue = date.fromisoformat(str(invoice.get("issue_date"))[:10])
        folder = output_root / issue.strftime("%Y") / issue.strftime("%m")
        revision = int(invoice.get("revisionNo") or 0)
        suffix = f"_V{revision + 1}" if revision else ""
        name = f"{invoice.get('invoice_number')}_{invoice.get('kind')}{suffix}.pdf"
        return folder / name

    def public_pdf_name(invoice):
        clean = lambda value: re.sub(r"[^A-Za-z0-9_-]+", "_", str(value or "").strip()).strip("_")
        number = clean(invoice.get("invoice_number")) or f"Rechnung_{invoice.get('id') or ''}"
        project = clean((invoice.get("run") or {}).get("project_number"))
        return f"{number}_{project}.pdf" if project else f"{number}.pdf"

    def regie_summary_pdf_path(invoice):
        progress = invoice.get("progressBilling") or {}
        if progress.get("regieBillingMode") != "summary" or not (progress.get("regieSummary") or {}).get("days"):
            return None
        issue = date.fromisoformat(str(invoice.get("issue_date") or date.today().isoformat())[:10])
        clean = lambda value: re.sub(r"[^A-Za-z0-9_-]+", "_", str(value or "").strip()).strip("_")
        number = clean(invoice.get("invoice_number")) or f"Entwurf_{invoice.get('id')}"
        return output_root / "Regiebeilagen" / issue.strftime("%Y") / issue.strftime("%m") / f"{number}_Regie-Zusammenfassung.pdf"

    def ensure_regie_summary_pdf(invoice):
        path = regie_summary_pdf_path(invoice)
        if path is None:
            return None
        render_regie_summary_pdf(invoice, path)
        return path

    def enrich_correction(invoice):
        invoice = enrich_billing_recipient(invoice)
        original_id = invoice.get("corrects_invoice_id")
        if not original_id:
            return invoice
        original = store.invoice(original_id)
        invoice["correctedInvoice"] = {
            "invoiceNumber": original.get("invoice_number"), "issueDate": original.get("issue_date")
        }
        return invoice

    def notify_cloud_regie_billed(invoice):
        progress = invoice.get("progressBilling") or {}
        report_ids = [str(value).strip() for value in progress.get("reportIdsToBill") or [] if str(value).strip()]
        job_id = str(progress.get("jobId") or (invoice.get("run") or {}).get("project_number") or "").strip()
        token = str(os.environ.get("KRISTINE_ADMIN_TOKEN") or os.environ.get("ADMIN_TOKEN") or "").strip()
        if not report_ids or not job_id.isdigit() or not token:
            return {"notified": False, "reason": "Keine verknüpften Regieberichte oder keine Cloud-Anmeldung."}
        base = str(os.environ.get("KRISTINE_API_BASE") or "https://protokoll.krista.at").rstrip("/")
        url = f"{base}/admin/api/job/{job_id}/documentation/regie-reports-billed"
        payload = json.dumps({"reportIds":report_ids,"invoiceId":invoice.get("id"),"invoiceNumber":invoice.get("invoice_number"),"kind":invoice.get("kind"),"issueDate":invoice.get("issue_date")}).encode("utf-8")
        request_cloud = urllib.request.Request(url, data=payload, headers={"Content-Type":"application/json","Accept":"application/json","X-Admin-Token":token,"User-Agent":"KRISTINE-Brain/1.0"}, method="POST")
        try:
            with urllib.request.urlopen(request_cloud, timeout=5) as response:
                result = json.loads(response.read().decode("utf-8") or "{}")
            return {"notified": bool(result.get("ok")), "changed": int(result.get("changed") or 0)}
        except Exception as error:
            return {"notified": False, "warning": str(error)}

    @app.post("/api/outgoing/invoices/<int:invoice_id>/issue")
    def outgoing_invoice_issue(invoice_id):
        try:
            draft = store.invoice(invoice_id, live=True)
            existing_ww_numbers = ww_invoice_numbers(draft.get("issue_date"))
            invoice = enrich_correction(store.prepare_issue(invoice_id, existing_ww_numbers))
            destination = pdf_path_for(invoice)
            if not destination.exists() or not invoice.get("pdf_sha256"):
                render_invoice_pdf(invoice, store.settings(), destination)
                invoice = store.attach_pdf(invoice_id, destination)
            appendix = ensure_regie_summary_pdf(invoice)
            try:
                project_closure = close_finished_project_after_invoice(invoice)
            except Exception as close_error:
                project_closure = {"closed": False, "warning": str(close_error)}
            regie_status = notify_cloud_regie_billed(invoice)
            return jsonify({
                "ok": True, "invoice": invoice,
                "pdfUrl": f"/api/outgoing/invoices/{invoice_id}/pdf",
                "regieSummaryPdfUrl": f"/api/outgoing/invoices/{invoice_id}/regie-summary.pdf" if appendix else "",
                "projectClosure": project_closure,
                "regieStatus": regie_status,
            })
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.get("/api/outgoing/invoices/<int:invoice_id>/number-preview")
    def outgoing_invoice_number_preview(invoice_id):
        try:
            draft = store.invoice(invoice_id, live=True)
            existing_ww_numbers = ww_invoice_numbers(draft.get("issue_date"))
            return jsonify({
                "ok": True,
                "invoiceNumber": store.next_number_preview(draft.get("issue_date"), existing_ww_numbers),
            })
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.post("/api/outgoing/invoices/<int:invoice_id>/revision")
    def outgoing_invoice_revision(invoice_id):
        try:
            return jsonify({"ok": True, "invoice": store.begin_revision(invoice_id)})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.get("/api/outgoing/invoices/<int:invoice_id>/preview.pdf")
    def outgoing_invoice_preview(invoice_id):
        try:
            invoice = enrich_correction(store.invoice(invoice_id, live=True))
            preview_root = output_root / "_Entwuerfe"
            destination = preview_root / f"Entwurf_{invoice_id}.pdf"
            render_invoice_pdf(invoice, store.settings(), destination)
            return send_file(destination, mimetype="application/pdf", as_attachment=False, download_name=destination.name)
        except Exception as exc:
            return _json_error(jsonify, exc)

    def source_pdf_path(invoice):
        own_path = Path(str(invoice.get("pdf_path") or ""))
        if own_path.is_file() and own_path.suffix.lower() == ".pdf":
            return own_path
        if str(invoice.get("source") or "").upper() != "WW" or not callable(search_pdf):
            raise ValueError("Rechnungs-PDF fehlt.")
        invoice_number = str(invoice.get("invoice_number") or "").strip()
        if not invoice_number:
            raise ValueError("Rechnungsnummer fehlt.")
        for candidate in search_pdf([invoice_number]):
            path = Path(str(candidate.get("path") or ""))
            if path.is_file() and path.suffix.lower() == ".pdf":
                return path
        raise ValueError("Original-PDF der WinWorker-Rechnung wurde nicht gefunden.")

    @app.get("/api/outgoing/invoices/<int:invoice_id>/preview.png")
    def outgoing_invoice_preview_image(invoice_id):
        try:
            import pymupdf

            invoice = enrich_correction(store.invoice(invoice_id, live=True))
            if str(invoice.get("status") or "") == "draft":
                preview_root = output_root / "_Entwuerfe"
                pdf_path = preview_root / f"Entwurf_{invoice_id}.pdf"
                render_invoice_pdf(invoice, store.settings(), pdf_path)
            else:
                pdf_path = source_pdf_path(invoice)
            with pymupdf.open(pdf_path) as document:
                if document.page_count < 1:
                    raise ValueError("Die Rechnungs-PDF enthält keine Seite.")
                pixmap = document[0].get_pixmap(matrix=pymupdf.Matrix(1.8, 1.8), alpha=False)
                payload = pixmap.tobytes("png")
            response = make_response(payload)
            response.headers["Content-Type"] = "image/png"
            response.headers["Content-Disposition"] = f"inline; filename=Vorschau_{invoice_id}.png"
            return response
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.get("/api/outgoing/invoices/<int:invoice_id>/pdf")
    def outgoing_invoice_pdf(invoice_id):
        try:
            invoice = store.invoice(invoice_id)
            path = Path(str(invoice.get("pdf_path") or ""))
            if not path.is_file():
                raise ValueError("Rechnungs-PDF fehlt.")
            # KRISTINE invoices retain their immutable issued PDF in the archive,
            # while the customer-facing download uses the current layout.
            # Never re-render imported WinWorker originals or change financial data.
            if str(invoice.get("source") or "").upper() != "WW" and str(invoice.get("status") or "").lower() == "issued":
                invoice = enrich_correction(store.invoice(invoice_id, live=True))
                display_dir = output_root / "_Aktuelle_Darstellung"
                display_dir.mkdir(parents=True, exist_ok=True)
                display_path = display_dir / f"Rechnung_{invoice_id}_aktuell.pdf"
                render_invoice_pdf(invoice, store.settings(), display_path)
                path = display_path
            response = send_file(path, mimetype="application/pdf", as_attachment=False, download_name=public_pdf_name(invoice), conditional=False)
            response.headers["Cache-Control"] = "no-store"
            return response
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.get("/api/outgoing/invoices/<int:invoice_id>/source-pdf")
    def outgoing_invoice_source_pdf(invoice_id):
        try:
            invoice = store.invoice(invoice_id)
            path = source_pdf_path(invoice)
            return send_file(path, mimetype="application/pdf", as_attachment=False, download_name=public_pdf_name(invoice))
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.get("/api/outgoing/invoices/<int:invoice_id>/regie-summary.pdf")
    def outgoing_invoice_regie_summary_pdf(invoice_id):
        try:
            invoice = store.invoice(invoice_id, live=True)
            path = ensure_regie_summary_pdf(invoice)
            if path is None:
                raise ValueError("Diese Rechnung hat keine Regie-Zusammenfassung als Beilage.")
            return send_file(path, mimetype="application/pdf", as_attachment=False, download_name=path.name)
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.post("/api/outgoing/invoices/<int:invoice_id>/send-email")
    def outgoing_invoice_send_email(invoice_id):
        try:
            invoice = store.invoice(invoice_id)
            if str(invoice.get("status") or "") != "issued":
                raise ValueError("Nur ausgestellte Rechnungen können versendet werden.")
            data = request.get_json(silent=True) or {}
            recipients = [x.strip() for x in str(data.get("to") or "").replace(";", ",").split(",") if x.strip()]
            cc = [x.strip() for x in str(data.get("cc") or "").replace(";", ",").split(",") if x.strip()]
            if not recipients or any("@" not in x for x in recipients + cc):
                raise ValueError("Bitte gültige E-Mail-Adressen eingeben.")
            host, user, password = (str(os.environ.get(k) or "").strip() for k in ("SMTP_HOST", "SMTP_USER", "SMTP_PASS"))
            port = int(os.environ.get("SMTP_PORT") or 587)
            sender = str(os.environ.get("MAIL_FROM") or user).strip()
            if not host or not user or not password or not sender:
                raise ValueError("Der E-Mail-Versand ist noch nicht vollständig eingerichtet.")
            pdf_path = source_pdf_path(invoice)
            number = str(invoice.get("invoice_number") or invoice_id)
            subject = str(data.get("subject") or f"Rechnung {number}").strip()
            body = str(data.get("message") or "Anbei erhalten Sie unsere Rechnung.\n\nVielen Dank für die gute Zusammenarbeit.").strip()
            signature = """<p>Mit farbenfrohen Grüßen aus Frastanz</p><p><strong style=\"font-size:18px\">MMSt. Ing. Alexander Krista</strong><br>Maler- &amp; Baumeister<br>Geschäftsleitung<br>M +43 664 3203577</p><p><strong>Farben Krista GmbH &amp; Co KG</strong><br>Feldkircherstr. 45, 6820 Frastanz<br>T +43 (0)5522 53940, <a href=\"https://www.krista.at\">www.krista.at</a></p><p><img src=\"cid:krista-logo\" width=\"300\" style=\"display:block;width:300px;max-width:100%;height:auto\" alt=\"Farben Krista\"></p>"""
            mail = EmailMessage()
            mail["From"], mail["To"], mail["Subject"] = sender, ", ".join(recipients), subject
            if cc:
                mail["Cc"] = ", ".join(cc)
            mail.set_content(body + "\n\nMit farbenfrohen Grüßen aus Frastanz\n\nMMSt. Ing. Alexander Krista\nMaler- & Baumeister | Geschäftsleitung\nM +43 664 3203577\n\nFarben Krista GmbH & Co KG\nFeldkircherstr. 45, 6820 Frastanz\nT +43 (0)5522 53940 | www.krista.at")
            mail.add_alternative("<div style=\"font:15px/1.5 Arial,sans-serif;color:#222\">" + body.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\n", "<br>") + "<br><br>" + signature + "</div>", subtype="html")
            logo_path = Path(__file__).resolve().parent / "krista-logo.png"
            if logo_path.is_file():
                mail.get_payload()[-1].add_related(logo_path.read_bytes(), maintype="image", subtype="png", cid="<krista-logo>", filename="krista-logo.png")
            mail.add_attachment(pdf_path.read_bytes(), maintype="application", subtype="pdf", filename=public_pdf_name(invoice))
            appendix = ensure_regie_summary_pdf(invoice)
            if appendix:
                mail.add_attachment(appendix.read_bytes(), maintype="application", subtype="pdf", filename=appendix.name)
            with smtplib.SMTP(host, port, timeout=30) as smtp:
                smtp.starttls()
                smtp.login(user, password)
                smtp.send_message(mail)
            log_dir = output_root / "_Versand"
            log_dir.mkdir(parents=True, exist_ok=True)
            with (log_dir / "rechnungsversand.jsonl").open("a", encoding="utf-8") as log:
                log.write(json.dumps({"sentAt": datetime.now().isoformat(timespec="seconds"), "invoiceId": invoice_id, "invoiceNumber": number, "to": recipients, "cc": cc, "subject": subject}, ensure_ascii=False) + "\n")
            return jsonify({"ok": True, "sent": True, "invoiceNumber": number, "to": recipients, "cc": cc})
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.get("/api/outgoing/next-number")
    def outgoing_next_number():
        try:
            issue_date = str(request.args.get("date") or date.today().isoformat())[:10]
            existing_ww_numbers = ww_invoice_numbers(issue_date)
            return jsonify({
                "ok": True,
                "invoiceNumber": store.next_number_preview(issue_date, existing_ww_numbers),
                "issueDate": issue_date,
            })
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.post("/api/outgoing/invoices/<int:invoice_id>/open-outlook")
    def outgoing_invoice_open_outlook(invoice_id):
        try:
            invoice = store.invoice(invoice_id)
            if str(invoice.get("status") or "") != "issued":
                raise ValueError("Nur ausgestellte Rechnungen können in Outlook geöffnet werden.")
            data = request.get_json(silent=True) or {}
            recipients = [x.strip() for x in str(data.get("to") or "").replace(";", ",").split(",") if x.strip()]
            cc = [x.strip() for x in str(data.get("cc") or "").replace(";", ",").split(",") if x.strip()]
            if not recipients or any("@" not in x for x in recipients + cc):
                raise ValueError("Bitte gültige E-Mail-Adressen eingeben.")
            pdf_path = source_pdf_path(invoice)
            number = str(invoice.get("invoice_number") or invoice_id)
            subject = str(data.get("subject") or f"Rechnung {number}").strip()
            message = str(data.get("message") or "Guten Tag,\n\nim Anhang erhalten Sie unsere Rechnung.").strip()
            signature_text = "Mit farbenfrohen Grüßen aus Frastanz\n\nMMSt. Ing. Alexander Krista\nMaler- & Baumeister | Geschäftsleitung\nM +43 664 3203577\n\nFarben Krista GmbH & Co KG\nFeldkircherstr. 45, 6820 Frastanz\nT +43 (0)5522 53940 | www.krista.at"
            signature_html = "<p>Mit farbenfrohen Grüßen aus Frastanz</p><p><strong style='font-size:18px'>MMSt. Ing. Alexander Krista</strong><br>Maler- &amp; Baumeister<br>Geschäftsleitung<br>M +43 664 3203577</p><p><strong>Farben Krista GmbH &amp; Co KG</strong><br>Feldkircherstr. 45, 6820 Frastanz<br>T +43 (0)5522 53940 · <a href='https://www.krista.at'>www.krista.at</a></p><p><img src='cid:krista-logo' width='300' style='display:block;width:300px;max-width:100%;height:auto' alt='Farben Krista'></p>"
            draft = EmailMessage(policy=policy.SMTP)
            draft["X-Unsent"] = "1"
            draft["To"] = ", ".join(recipients)
            if cc:
                draft["Cc"] = ", ".join(cc)
            draft["Subject"] = subject
            draft.set_content(message + "\n\n" + signature_text, charset="utf-8")
            draft.add_alternative("<div style='font:15px/1.5 Calibri,Arial,sans-serif;color:#222'>" + html.escape(message).replace("\n", "<br>") + "<br><br>" + signature_html + "</div>", subtype="html", charset="utf-8")
            logo_path = Path(__file__).resolve().parent / "krista-logo.png"
            if logo_path.is_file():
                draft.get_payload()[-1].add_related(logo_path.read_bytes(), maintype="image", subtype="png", cid="<krista-logo>", filename="krista-logo.png")
            draft.add_attachment(pdf_path.read_bytes(), maintype="application", subtype="pdf", filename=public_pdf_name(invoice))
            appendix = ensure_regie_summary_pdf(invoice)
            if appendix:
                draft.add_attachment(appendix.read_bytes(), maintype="application", subtype="pdf", filename=appendix.name)
            draft_dir = output_root / "_Outlook-Entwuerfe"
            draft_dir.mkdir(parents=True, exist_ok=True)
            draft_path = draft_dir / f"Rechnung_{number}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.eml"
            draft_path.write_bytes(draft.as_bytes(policy=policy.SMTP))
            return jsonify({
                "ok": True,
                "opened": False,
                "invoiceNumber": number,
                "downloadUrl": f"/api/outgoing/outlook-drafts/{draft_path.name}",
            })
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.get("/api/outgoing/outlook-drafts/<path:name>")
    def outgoing_outlook_draft_download(name):
        try:
            safe_name = Path(str(name or "")).name
            if safe_name != name or not safe_name.lower().endswith(".eml"):
                raise ValueError("Ungültiger Outlook-Entwurf.")
            path = output_root / "_Outlook-Entwuerfe" / safe_name
            if not path.is_file():
                raise ValueError("Outlook-Entwurf wurde nicht gefunden.")
            return send_file(path, mimetype="message/rfc822", as_attachment=True, download_name=safe_name)
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.put("/api/outgoing/invoices/<int:invoice_id>/debtor-meta")
    def outgoing_debtor_meta_put(invoice_id):
        try:
            item = store.update_debtor_meta(invoice_id, request.get_json(silent=True) or {})
            return jsonify({"ok": True, "item": item})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.post("/api/outgoing/invoices/<int:invoice_id>/dunnings")
    def outgoing_dunning_post(invoice_id):
        try:
            payload = request.get_json(silent=True) or {}
            dunning = store.prepare_dunning(invoice_id, payload.get("dunningDate"))
            snapshot = dunning.get("snapshot") or {}
            item = snapshot.get("openItem") or {}
            stamp = date.fromisoformat(str(dunning.get("dunning_date"))[:10])
            folder = output_root / "Mahnungen" / stamp.strftime("%Y") / stamp.strftime("%m")
            number = str(item.get("invoiceNumber") or invoice_id).replace("/", "-").replace("\\", "-")
            destination = folder / f"{number}_Mahnung_{int(dunning['level'])}.pdf"
            if dunning.get("status") != "issued" or not destination.is_file():
                render_dunning_pdf(dunning, store.settings(), destination)
                dunning = store.attach_dunning_pdf(dunning["id"], destination)
            return jsonify({
                "ok": True, "dunning": dunning,
                "pdfUrl": f"/api/outgoing/dunnings/{int(dunning['id'])}/pdf",
            })
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.get("/api/outgoing/dunnings/<int:dunning_id>/pdf")
    def outgoing_dunning_pdf(dunning_id):
        try:
            dunning = store.dunning(dunning_id)
            path = Path(str(dunning.get("pdf_path") or ""))
            if not path.is_file():
                raise ValueError("Mahnungs-PDF fehlt.")
            return send_file(path, mimetype="application/pdf", as_attachment=False, download_name=path.name)
        except Exception as exc:
            return _json_error(jsonify, exc, 404)

    @app.post("/api/outgoing/runs/<int:run_id>/payments")
    def outgoing_payment_post(run_id):
        try:
            return jsonify({"ok": True, "payment": store.add_payment(run_id, request.get_json(silent=True) or {}), "run": store.run(run_id)})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.post("/api/outgoing/payments/<int:payment_id>/reverse")
    def outgoing_payment_reverse(payment_id):
        try:
            return jsonify({"ok": True, "payment": store.reverse_payment(payment_id)})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.post("/api/outgoing/invoices/<int:invoice_id>/corrections")
    def outgoing_correction_post(invoice_id):
        try:
            return jsonify({"ok": True, "invoice": store.create_correction_draft(invoice_id, request.get_json(silent=True) or {})})
        except Exception as exc:
            return _json_error(jsonify, exc)

    @app.get("/api/outgoing/periods")
    def outgoing_periods_get():
        return jsonify({"ok": True, "periods": store.periods()})

    def period_revenue_summary(period):
        text = str(period or "").replace("-", "").strip()
        if len(text) != 6 or not text.isdigit():
            raise ValueError("Monat muss als JJJJMM angegeben werden.")
        year, month = int(text[:4]), int(text[4:])
        if year < 2000 or month < 1 or month > 12:
            raise ValueError("Monat ist ungültig.")
        annual = combined_company_revenue_year(year)
        row = dict(annual["monthlyRevenue"][month - 1])
        row.update({"period": text, "year": year})
        return row

    @app.get("/api/outgoing/period-summary")
    def outgoing_period_summary():
        try:
            return jsonify({"ok": True, "summary": period_revenue_summary(request.args.get("period"))})
        except Exception as exc:
            return _json_error(jsonify, exc, 500)

    @app.post("/api/outgoing/periods/close")
    def outgoing_period_close():
        try:
            data = request.get_json(silent=True) or {}
            summary = period_revenue_summary(data.get("period"))
            return jsonify({
                "ok": True,
                **store.close_period(data.get("period"), data.get("closedBy")),
                "summary": summary,
            })
        except Exception as exc:
            return _json_error(jsonify, exc)

    if callable(sql_connection) and not _SYNC_THREAD_STARTED:
        _SYNC_THREAD_STARTED = True

        def nightly_ww_sync():
            while True:
                now = datetime.now()
                target = now.replace(hour=2, minute=15, second=0, microsecond=0)
                if target <= now:
                    target += timedelta(days=1)
                threading.Event().wait(max(60, (target - now).total_seconds()))
                try:
                    result = sync_from_ww()
                    print(f"KRISTINE WW debtor sync: {result['imported']} new | {result['skipped']} existing")
                except Exception as exc:
                    print(f"KRISTINE WW debtor sync failed: {exc}")

        threading.Thread(target=nightly_ww_sync, name="kristine-ww-debtor-sync", daemon=True).start()

    from brain_issued_invoice_sync import start_from_environment
    start_from_environment(store)

    app._krista_outgoing = True
    _INSTALLED = True
    print("KRISTINE outgoing invoices + debtor open items: WW sync 02:15 | TR/SR | payments | corrections")


OUTGOING_PAGE = r'''<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>KRISTINE · Ausgangsrechnungen</title>
<style>
:root{--bg:#0b0e12;--card:#12171d;--card2:#171e26;--line:#2a3440;--text:#eef3f7;--muted:#9aabb9;--blue:#70a8ff;--green:#7bd99b;--red:#ff8c8c;--amber:#f5ca68}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.4 system-ui,-apple-system,Segoe UI,sans-serif}button,input,select,textarea{font:inherit}button{cursor:pointer}.top{position:sticky;top:0;z-index:5;display:flex;justify-content:space-between;gap:12px;align-items:center;padding:12px 18px;background:#0d1217ee;border-bottom:1px solid var(--line);backdrop-filter:blur(8px)}.top h1{font-size:18px;margin:0}.top a{color:var(--text);text-decoration:none}.next-number{display:inline-flex;align-items:baseline;gap:7px;margin-top:5px;padding:4px 9px;border:1px solid #385c46;border-radius:999px;background:#111b16;color:#a7dcb8;font-size:11px}.next-number strong{color:#fff;font-size:14px;letter-spacing:.03em;font-variant-numeric:tabular-nums}.layout{display:grid;grid-template-columns:minmax(280px,360px) 1fr;gap:14px;padding:14px;max-width:1600px;margin:auto}.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px}.side{position:sticky;top:70px;align-self:start;max-height:calc(100vh - 84px);overflow:auto}.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.grow{flex:1}.grid{display:grid;grid-template-columns:repeat(2,minmax(180px,1fr));gap:10px}.grid3{display:grid;grid-template-columns:repeat(3,minmax(120px,1fr));gap:10px}label{display:grid;gap:4px;color:var(--muted);font-size:12px}input,select,textarea{width:100%;border:1px solid var(--line);border-radius:9px;background:#0e1318;color:var(--text);padding:9px 10px;min-height:40px}textarea{min-height:70px;resize:vertical}button{border:1px solid var(--line);border-radius:9px;background:#202a34;color:var(--text);padding:9px 12px;min-height:40px;font-weight:700}button.primary{background:#276bd2;border-color:#397ee9}button.good{background:#17643d;border-color:#248656}button.danger{background:#63252a;border-color:#8b383e}button.ghost{background:transparent}.muted{color:var(--muted)}.small{font-size:12px}.money{font-variant-numeric:tabular-nums;text-align:right}.run,.project,.invoice,.payment{border:1px solid var(--line);border-radius:10px;padding:10px;margin-top:8px;background:var(--card2)}.run.active,.project.active{border-color:var(--blue)}.head{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}.pill{display:inline-block;padding:2px 7px;border-radius:999px;background:#26323e;color:#cbd8e3;font-size:11px}.pill.open{background:#173c29;color:#8de6ac}.pill.closed{background:#3e2d18;color:#f5ce87}.summary{display:grid;grid-template-columns:repeat(4,minmax(110px,1fr));gap:8px;margin:10px 0}.summary>div{padding:10px;background:#0e1318;border:1px solid var(--line);border-radius:9px}.summary strong{display:block;font-size:17px}.section{margin-top:16px;padding-top:14px;border-top:1px solid var(--line)}.section h2,.section h3{margin:0 0 10px}.order-picker{margin:14px 0;padding:12px;border:1px solid #385c46;border-radius:11px;background:#101a15;overflow:auto}.order-picker summary{cursor:pointer;font-weight:900;color:#b8e4c5}.order-picker-table{width:100%;border-collapse:collapse;margin:10px 0}.order-picker-table th,.order-picker-table td{padding:7px;border-bottom:1px solid #26382d;text-align:left}.order-picker-table th{font-size:11px;color:var(--muted)}.order-picker-table input{width:auto;min-height:0}.order-picker-table .money{text-align:right}.lines{width:100%;border-collapse:collapse}.lines th,.lines td{padding:5px;vertical-align:top}.lines th{font-size:11px;color:var(--muted);text-align:left}.lines input{min-width:70px}.lines .desc{min-width:250px}.date-control{display:grid;grid-template-columns:40px 1fr 40px;gap:4px}.date-control button{padding:0}.quick-view{margin-top:14px}.quick-lines{width:100%;border-collapse:collapse}.quick-lines th,.quick-lines td{padding:8px;border-bottom:1px solid var(--line);text-align:left}.quick-lines th{font-size:11px;color:var(--muted)}.quick-lines td:last-child,.quick-lines th:last-child{text-align:right}.invoice-preview{display:block;width:100%;height:720px;margin-top:12px;border:1px solid var(--line);border-radius:10px;background:#fff}.message{position:fixed;right:14px;bottom:14px;max-width:420px;padding:12px 14px;border-radius:10px;background:#15202a;border:1px solid var(--line);box-shadow:0 8px 30px #0008;z-index:20}.message.error{background:#441f24;border-color:#8b383e}.hide{display:none!important}.modal{position:fixed;inset:0;background:#000b;z-index:10;display:grid;place-items:center;padding:20px}.modal>.card{width:min(700px,100%);max-height:90vh;overflow:auto}@media(max-width:900px){.layout{grid-template-columns:1fr}.side{position:static;max-height:none}.grid,.grid3,.summary{grid-template-columns:1fr 1fr}.invoice-preview{height:580px}}@media(max-width:560px){.grid,.grid3,.summary{grid-template-columns:1fr}.top{align-items:flex-start}.lines{display:block;overflow:auto}.invoice-preview{height:460px}}
.recent-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:9px}.recent-card{min-height:92px;text-align:left;background:var(--card2);padding:11px}.recent-card strong,.recent-card span{display:block}.recent-card .amount{margin-top:7px;color:var(--green);font-size:13px}
.lines tr.regie-report-head td{border-top:2px solid var(--blue);padding-top:14px}.lines tr.regie-report-head input{font-size:16px;font-weight:800;border-color:#3c67a0}.lines tr.regie-section-head input{font-weight:800;border:0;background:transparent;padding-left:0}.lines tr.regie-report-sum td{border-top:1px solid #617080;padding-top:9px;padding-bottom:14px}.lines tr.regie-report-sum input.desc{font-weight:800}.lines td.regie-hidden{display:none}.lines tr.regie-material-start td:nth-child(2){border-top:1px dashed #53616e;padding-top:12px}.lines tr.regie-material-start td:nth-child(2)::before{content:'Material';display:block;margin-bottom:6px;color:var(--green);font-weight:800;font-size:13px}
.lines{table-layout:fixed}.lines th:nth-child(1),.lines td:nth-child(1){width:42px}.lines th:nth-child(3),.lines td:nth-child(3){width:90px}.lines th:nth-child(4),.lines td:nth-child(4){width:82px}.lines th:nth-child(5),.lines td:nth-child(5){width:120px}.lines th:nth-child(6),.lines td:nth-child(6){width:88px}.lines th.pos-total-head,.lines td.pos-total-cell{width:125px;text-align:right;font-variant-numeric:tabular-nums}.lines th:last-child,.lines td:last-child{width:48px}.lines td.pos-total-cell{padding-top:15px;font-weight:800;white-space:nowrap}
.lines td:nth-child(2){position:relative}.insert-material-after{position:absolute;right:7px;top:50%;transform:translateY(-50%);min-height:27px;padding:3px 7px;font-size:11px;opacity:0;pointer-events:none}.lines tr:hover .insert-material-after,.insert-material-after:focus{opacity:1;pointer-events:auto}.lines tr:hover input.desc{padding-right:118px}
.lines tr.regie-report-sum td:nth-child(2){display:flex;gap:12px;align-items:end}.lines tr.regie-report-sum td:nth-child(2)>input.desc{flex:1}.report-material-discount::before,.work-discount-control span{content:'Rabatt Material %';display:block;margin-bottom:3px;color:var(--muted);font-size:10px;font-weight:700;white-space:nowrap}.work-discount-control{display:block;width:112px;flex:0 0 112px}.work-discount-control input{min-width:0}.report-material-discount{width:112px!important}
.pricing-factbox{grid-column:1/-1;display:grid;grid-template-columns:minmax(150px,220px) minmax(150px,220px) 1fr auto;gap:10px;align-items:end;padding:12px;border:1px solid #385c46;border-radius:11px;background:#111b16}.pricing-factbox .pricing-rule{align-self:center;color:var(--muted);font-size:12px;line-height:1.45}.pricing-factbox.locked input{opacity:.7}.pricing-factbox .pill{justify-self:start}@media(max-width:800px){.pricing-factbox{grid-template-columns:1fr 1fr}.pricing-factbox .pricing-rule{grid-column:1/-1}}
.line-footer{display:flex;gap:12px;align-items:stretch;justify-content:space-between;margin-top:6px}.line-footer>#addLine{align-self:flex-start;white-space:nowrap}.invoice-live-totals{display:grid;grid-template-columns:repeat(3,minmax(135px,1fr));gap:8px;margin-left:auto}.invoice-live-totals>div{min-width:135px;padding:8px 12px;border:1px solid var(--line);border-radius:9px;background:#0e1318;color:var(--muted);font-size:11px}.invoice-live-totals strong{display:block;margin-top:2px;color:var(--text);font-size:17px;font-variant-numeric:tabular-nums}.invoice-live-totals .gross{border-color:#385c46;background:#111b16}.invoice-live-totals .gross strong{color:var(--green)}@media(max-width:800px){.line-footer{align-items:flex-start;flex-direction:column}.invoice-live-totals{width:100%;margin-left:0}}@media(max-width:560px){.invoice-live-totals{grid-template-columns:1fr}}
.uid-tools{display:flex;gap:6px;align-items:center}.uid-tools input{flex:1;min-width:0}.uid-tools button,.uid-tools a{white-space:nowrap}.uid-hint{display:block;margin-top:5px}.uid-hint.required{color:var(--amber);font-weight:700}
.invoice-recipient{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;margin:14px 0;padding:14px;border:1px solid #385c46;border-radius:11px;background:#101a15}.invoice-recipient h3{margin:0 0 8px;color:#b8e4c5}.invoice-recipient address{font-style:normal;font-size:15px;line-height:1.5}.invoice-recipient address span{display:block}.invoice-recipient .recipient-note{margin-top:8px;color:var(--muted);font-size:11px}.invoice-recipient button{flex:0 0 auto}.address-scope{margin-top:14px;padding:12px;border:1px solid var(--line);border-radius:10px;background:#0e1318}.address-scope label{display:flex;grid-template-columns:none;align-items:flex-start;gap:9px;color:var(--text);font-size:13px}.address-scope input{width:auto;min-height:0;margin-top:3px}@media(max-width:560px){.invoice-recipient{display:block}.invoice-recipient button{margin-top:12px;width:100%}}
</style></head><body>
<header class="top"><div><a href="/">← KRISTINE</a><h1>Ausgangsrechnungen</h1><div class="next-number">Nächste freie Rechnungsnummer <strong id="nextInvoiceNumber">wird ermittelt …</strong></div></div><div class="row"><a class="ghost" href="/outgoing/invoice-book">Rechnungsbuch</a><button id="newStandaloneInvoice" class="primary">+ Neue Rechnung</button><a href="/outgoing/open-items"><button class="ghost">Debitoren-OP</button></a><button id="syncWw" class="ghost">WW abgleichen</button><button id="periodButton" class="ghost">Monatsabschluss</button><button id="settingsButton" class="ghost">Firmendaten</button></div></header>
<main class="layout"><aside class="card side"><label>Projekt, Kunde oder Rechnungsnummer suchen<div class="row"><input id="search" class="grow" placeholder="z. B. 202610014, 26025 oder Kundenname"><button id="searchButton">Suchen</button></div></label><div id="projects"></div><div class="section"><h3>Rechnungsläufe</h3><div id="runs" class="muted">Projekt auswählen.</div></div></aside><section><div id="empty" class="card">Projekt auswählen und einen Rechnungslauf anlegen.</div><div id="workspace" class="hide"></div><div id="recent" class="card section"><h3>Zuletzt bearbeitet</h3><div id="recentGrid" class="recent-grid"><span class="muted">Wird geladen …</span></div></div></section></main>
<div id="message" class="message hide"></div>
<div id="addressModal" class="modal hide"><div class="card"><div class="head"><h2>Rechnungsempfänger ändern</h2><button data-close="addressModal">×</button></div><p class="small muted">Diese Anschrift gilt für diesen Rechnungslauf und wird genau so auf der PDF gedruckt. Der Betreff bleibt davon getrennt.</p><div class="grid"><label>Firma<input id="addressCompany"></label><label>Ansprechpartner / z. H.<input id="addressName"></label><label>Straße<input id="addressStreet"></label><label>PLZ<input id="addressPostal"></label><label>Ort<input id="addressCity"></label><label>Land<input id="addressCountry"></label><label style="grid-column:1/-1">Kunden-UID<div class="uid-tools"><input id="addressUid"><button type="button" id="addressUidSearch">Aus WW suchen</button><button type="button" id="addressUidVerify">Prüfen</button></div></label></div><div id="addressMasterOption" class="address-scope"><label><input id="addressUpdateMaster" type="checkbox"> <span><strong>Auch Straße, PLZ und Ort in den Baustellen-Stammdaten speichern</strong><br><span class="small muted">Firma und Ansprechpartner bleiben dort in der ausführlichen Stammdatenmaske gepflegt.</span></span></label></div><div class="row section"><button id="addressSave" class="primary">Adresse speichern</button><button data-close="addressModal">Abbrechen</button></div></div></div>
<div id="newInvoiceModal" class="modal hide"><div class="card"><div class="head"><h2>Neue Rechnung</h2><button data-close="newInvoiceModal">×</button></div><p class="muted">Wo gehört die Rechnung hin?</p><div class="grid section"><button id="newProjectInvoice" class="primary">Baustelle</button><button id="newSaleInvoice" class="good">Verkauf ohne Projekt</button></div><p class="small muted">Baustelle: vorhandenes Projekt suchen. Verkauf: einfache Rechnung ohne Projektnummer; Nummerierung, Umsatz und Monatsabschluss laufen trotzdem gemeinsam weiter.</p></div></div>
<div id="saleModal" class="modal hide"><div class="card"><div class="head"><h2>Neue Verkaufsrechnung</h2><button data-close="saleModal">×</button></div><div class="grid"><div style="grid-column:1/-1"><label>Bestehenden Kunden in WinWorker suchen<div class="row"><input id="saleSearch" class="grow" placeholder="Name, Kundennummer, Straße oder Ort"><button type="button" id="saleSearchButton">Suchen</button></div></label><div id="saleResults" class="small"></div></div><label style="grid-column:1/-1">Firma (falls vorhanden)<input id="saleCustomer" autocomplete="organization"></label><label>Vorname<input id="saleFirstName" autocomplete="given-name"></label><label>Nachname<input id="saleLastName" autocomplete="family-name"></label><label>Straße<input id="saleStreet" autocomplete="street-address"></label><label>PLZ<input id="salePostal" autocomplete="postal-code"></label><label>Ort<input id="saleCity" autocomplete="address-level2"></label><label>Land<input id="saleCountry" value="Österreich" autocomplete="country-name"></label><label style="grid-column:1/-1">Betreff / Verkauf<input id="saleSubject" placeholder="z. B. Materialverkauf"></label></div><div class="row section"><button id="saleSave" class="primary">Rechnung erfassen</button><button data-close="saleModal">Abbrechen</button></div></div></div>
<div id="runModal" class="modal hide"><div class="card"><div class="head"><h2>Neuer Rechnungslauf</h2><button data-close="runModal">×</button></div><div class="grid"><label>Bezeichnung<input id="runLabel" placeholder="z. B. Fassade / Zusatzauftrag"></label><label>Kunden-UID<div class="uid-tools"><input id="runUid"><button type="button" id="runUidSearch">Aus WW suchen</button></div></label><label>Firma<input id="runCompany"></label><label>Name<input id="runName"></label><label>Straße<input id="runStreet"></label><label>PLZ<input id="runPostal"></label><label>Ort<input id="runCity"></label><label>Land<input id="runCountry" value="Österreich"></label></div><div class="row section"><button id="runSave" class="primary">Rechnungslauf anlegen</button><button data-close="runModal">Abbrechen</button></div></div></div>
<div id="invoiceKindModal" class="modal hide"><div class="card"><div class="head"><h2>Was möchtest du erstellen?</h2><button data-close="invoiceKindModal">×</button></div><p class="muted">Eine normale Rechnung bleibt von der Teilrechnungs-Kette getrennt.</p><div id="invoiceKindChoices" class="row section"></div></div></div>
<div id="paymentModal" class="modal hide"><div class="card"><div class="head"><h2>Zahlung buchen</h2><button data-close="paymentModal">×</button></div><div class="grid"><label style="grid-column:1/-1">Zu Rechnung<select id="payInvoice"></select></label><label>Datum<input id="payDate" type="date"></label><label>Brutto<input id="payGross" inputmode="decimal"></label><label>Netto (optional)<input id="payNet" inputmode="decimal"></label><label>USt (optional)<input id="payVat" inputmode="decimal"></label><label style="grid-column:1/-1">Text / Referenz<input id="payRef"></label></div><div class="row section"><button id="paySave" class="good">Zahlung buchen</button><button data-close="paymentModal">Abbrechen</button></div></div></div>
<div id="correctionModal" class="modal hide"><div class="card"><div class="head"><h2>Korrekturbeleg</h2><button data-close="correctionModal">×</button></div><p id="correctionTargetText" class="small muted"></p><div class="grid"><label>Art<select id="correctionKind"><option value="GS">Gutschrift</option><option value="ST">Stornorechnung (nur offener Monat)</option></select></label><label>Datum<input id="correctionDate" type="date"></label><label id="creditGrossLabel">Gutschrift Brutto<input id="creditGross" inputmode="decimal"></label><label style="grid-column:1/-1">Begründung<input id="correctionReason"></label></div><div class="row section"><button id="correctionSave" class="danger">Korrekturentwurf anlegen</button><button data-close="correctionModal">Abbrechen</button></div></div></div>
<div id="mailModal" class="modal hide"><div class="card"><div class="head"><h2>Rechnung per E-Mail senden</h2><button data-close="mailModal">×</button></div><div class="grid"><label style="grid-column:1/-1">Empfänger<input id="mailTo" type="email" placeholder="wird aus den Stammdaten übernommen"></label><label style="grid-column:1/-1">CC – Bauleitung / Architekt<input id="mailCc" placeholder="wird aus den Stammdaten übernommen"></label><label style="grid-column:1/-1">Betreff<input id="mailSubject"></label><label style="grid-column:1/-1">Nachricht<textarea id="mailText"></textarea></label></div><p class="small muted">„In Outlook öffnen“ erstellt die Original-Mail mit PDF-Anhang und deiner normalen Outlook-Signatur. Vor dem Senden kannst du alles prüfen und ändern.</p><div class="row section"><button id="mailOutlook" class="good">In Outlook öffnen</button><button id="mailSend">Direkt senden</button><button data-close="mailModal">Abbrechen</button></div></div></div>
<div id="periodModal" class="modal hide"><div class="card"><div class="head"><h2>Monatsabschluss</h2><button data-close="periodModal">×</button></div><p class="muted">Gemeinsamer Rechnungsstand aus WinWorker und KRISTINE. Doppelte Rechnungsnummern werden nur einmal gezählt. Der Abschluss sperrt danach den KRISTINE-Monat; WinWorker bleibt dort separat geführt.</p><label>Monat<input id="periodValue" type="month"></label><div id="periodSummary" class="summary"><div>Umsatz netto<strong>–</strong></div><div>Belege<strong>–</strong></div><div>WinWorker<strong>–</strong></div><div>KRISTINE<strong>–</strong></div></div><div class="row section"><button id="periodClose" class="danger">Monat endgültig abschließen</button><button data-close="periodModal">Abbrechen</button></div><div id="closedPeriods" class="section small muted"></div></div></div>
<script src="/api/outgoing/regie-billing-core.js"></script>
<script>
(()=>{const $=id=>document.getElementById(id),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),money=n=>new Intl.NumberFormat('de-AT',{style:'currency',currency:'EUR'}).format(Number(n||0)),today=()=>new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);let selectedProject=null,selectedRun=null,editing=null,correctionTarget=null,saleSelectedCustomer=null,settings={};
function msg(t,error=false){const e=$('message');e.textContent=t;e.className='message'+(error?' error':'');setTimeout(()=>e.classList.add('hide'),4500)}async function api(url,opt={}){if(url==='/api/outgoing/runs'&&opt.method==='POST'&&opt.body&&selectedProject){const body=JSON.parse(opt.body),designation=projectDesignation(selectedProject);body.projectTitle=body.projectTitle||designation;body.label=body.label||designation;opt={...opt,body:JSON.stringify(body)}}const r=await fetch(url,{cache:'no-store',headers:{'Content-Type':'application/json',...(opt.headers||{})},...opt}),d=await r.json();if(!r.ok||!d.ok)throw Error(d.error||'Fehler');return d}function open(id){$(id).classList.remove('hide')}function close(id){$(id).classList.add('hide')}document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>close(b.dataset.close));
function recipientLines(r){const company=String(r?.customer_company||'').trim(),name=String(r?.customer_name||'').trim(),country=String(r?.customer_country||'').trim(),domestic=['österreich','austria','at'].includes(country.toLocaleLowerCase('de-AT'));return [company,company&&name?`z. H. ${name}`:name,String(r?.customer_street||'').trim(),[r?.customer_postal_code,r?.customer_city].filter(Boolean).join(' ').trim(),domestic?'':country].filter(Boolean)}
function invoiceRecipientBlock(r){return `<div id="invoiceRecipientBlock" class="invoice-recipient"><div><h3>Rechnungsempfänger</h3><address>${recipientLines(r).map(line=>`<span>${esc(line)}</span>`).join('')}</address><div class="recipient-note">Diese Anschrift wird auf die PDF gedruckt. Änderungen in den Stammdaten überschreiben diesen Rechnungslauf nicht automatisch.</div></div><button type="button" id="editorEditRecipient">Adresse ändern</button></div>`}
function runMeta(r){const sale=r.project_index==null&&!r.project_number,prefix=sale?'Verkauf ohne Projekt':`Projekt ${r.project_number}`;return `${prefix} · ${r.customer_company||r.customer_name} · ${r.customer_street}, ${r.customer_postal_code} ${r.customer_city}`}
async function loadNextNumber(){try{const d=await api('/api/outgoing/next-number?date='+encodeURIComponent(today()));$('nextInvoiceNumber').textContent=d.invoiceNumber||'–';$('nextInvoiceNumber').title='Stand für '+(d.issueDate||today())}catch(e){$('nextInvoiceNumber').textContent='nicht verfügbar';$('nextInvoiceNumber').title=e.message}}
async function init(){const d=await api('/api/outgoing/settings');settings=d.settings;$('payDate').value=today();$('correctionDate').value=today();$('periodValue').value=today().slice(0,7);await Promise.all([loadRecent(),loadNextNumber()]);const params=new URLSearchParams(location.search),runId=Number(params.get('run')),invoiceId=Number(params.get('invoice')),action=linkedInvoiceAction();if(Number.isInteger(runId)&&runId>0){await loadRun(runId);if(action){await startLinkedInvoiceAction(action,invoiceId);return}if(Number.isInteger(invoiceId)&&invoiceId>0){const target=(selectedRun.invoices||[]).find(row=>Number(row.id)===invoiceId);if(!target)msg('Die verlinkte Rechnung wurde in diesem Lauf nicht gefunden.',true);else if(target.status==='draft'){editInvoice(target);requestAnimationFrame(()=>$('editorTitle')?.scrollIntoView({behavior:'smooth',block:'start'}))}else quickInvoice(target.id,true)}return}const project=params.get('project');if(project){$('search').value=project;await search(true);if(action)await startLinkedInvoiceAction(action)}}
async function loadRecent(){const d=await api('/api/outgoing/runs'),rows=[...d.runs].sort((a,b)=>Number(b.id)-Number(a.id)).slice(0,6);$('recentGrid').innerHTML=rows.map(x=>`<button class="recent-card" data-recent="${x.id}"><strong>${esc(x.project_number||'Verkauf')} · ${esc(x.customer_company||x.customer_name)}</strong><span class="small muted">${esc(x.project_title||x.label)}</span><span class="amount">${x.invoiceCount} Beleg(e) · offen ${money(x.currentOpen)}</span></button>`).join('')||'<span class="muted">Noch keine Rechnungsläufe vorhanden.</span>';$('recentGrid').querySelectorAll('[data-recent]').forEach(button=>button.onclick=async()=>{const x=rows.find(row=>row.id===Number(button.dataset.recent));if(!x)return;selectedProject=x.project_index==null?null:{projectIndex:x.project_index,projectNumber:x.project_number,title:x.project_title||x.label,company:x.customer_company,customer:x.customer_name,address:[x.customer_street,[x.customer_postal_code,x.customer_city].filter(Boolean).join(' ')].filter(Boolean).join(', ')};await loadRun(x.id)})}
async function search(autoSelect=false){const q=$('search').value.trim();if(q.length<2)return[];const [d,allRuns]=await Promise.all([api('/api/outgoing/project-search?q='+encodeURIComponent(q)),api('/api/outgoing/runs')]);const normSearch=x=>String(x||'').toLocaleLowerCase('de-AT').normalize('NFD').replace(/[\u0300-\u036f]/g,'');const matchingRuns=(allRuns.runs||[]).filter(r=>[r.project_number,r.customer_name,r.customer_company,r.project_title,r.label,...(r.invoiceNumbers||[])].some(v=>normSearch(v).includes(normSearch(q))));let projects=d.projects||[],linked=linkedProjectContext();if(!projects.length&&linked&&String(linked.projectNumber)===q)projects=[linked];$('projects').innerHTML=projects.map((p,i)=>`<div class="project" data-p="${i}"><strong>${esc(p.projectNumber)} · ${esc(p.company||p.customer)}</strong><div class="small muted">${esc(p.title||p.site)}<br>${esc(p.address)}</div></div>`).join('')||'<div class="muted">Kein Projekt gefunden.</div>';const elements=[...$('projects').children];elements.forEach((e,i)=>e.onclick=()=>selectProject(projects[i],e));if(matchingRuns.length){const host=$('projects');for(const run of matchingRuns){const e=document.createElement('div');e.className='project';const numbers=(run.invoiceNumbers||[]).filter(n=>normSearch(n).includes(normSearch(q)));e.innerHTML='<strong>'+esc(run.project_number||'Verkauf')+' · '+esc(run.customer_company||run.customer_name)+'</strong><div class="small muted">'+esc(run.project_title||run.label)+' · Lauf '+esc(run.id)+'</div>';if(numbers.length){const detail=document.createElement('div');detail.className='small';detail.textContent='Rechnung: '+numbers.join(', ');e.appendChild(detail)}e.onclick=async()=>{selectedProject=null;await loadRun(Number(run.id))};host.appendChild(e)}}else if(!projects.length){$('projects').innerHTML='<div class="muted">Kein Projekt oder Rechnungslauf gefunden.</div>'}if(autoSelect&&projects.length&&!matchingRuns.length){const i=Math.max(0,projects.findIndex(p=>String(p.projectNumber)===q));await selectProject(projects[i],elements[i])}return projects}
async function selectProject(p,e){selectedProject=p;selectedRun=null;document.querySelectorAll('.project').forEach(x=>x.classList.remove('active'));e?.classList.add('active');let synced=null;if(p.projectIndex!=null){try{synced=await api('/api/outgoing/projects/'+encodeURIComponent(p.projectIndex)+'/sync-history',{method:'POST',body:'{}'})}catch(err){msg('WW-Rechnungshistorie konnte nicht geladen werden: '+err.message,true)}}$('empty').classList.remove('hide');$('workspace').classList.add('hide');$('empty').innerHTML=`<div class="head"><div><h2>${esc(p.projectNumber)} · ${esc(p.title)}</h2><div class="muted">${esc(p.company||p.customer)} · ${esc(p.address)}</div></div><button id="newRun" class="primary">Neuer Rechnungslauf</button></div>`;$('newRun').onclick=showRun;const runs=await loadRuns();if(synced?.runId){await loadRun(synced.runId);if(synced.imported)msg(`${synced.imported} WW-Vorgängerrechnung(en) übernommen. Die nächste Teilrechnung wird korrekt fortgeführt.`)}return runs}
async function loadRuns(){if(!selectedProject)return[];const query=selectedProject.projectIndex!=null?'projectIndex='+encodeURIComponent(selectedProject.projectIndex):'projectNumber='+encodeURIComponent(selectedProject.projectNumber);const d=await api('/api/outgoing/runs?'+query),runs=d.runs||[];$('runs').innerHTML=runs.map(x=>`<div class="run ${selectedRun?.id===x.id?'active':''}" data-id="${x.id}"><div class="head"><strong>${esc(x.label)}</strong><span class="pill ${x.status}">${x.status==='open'?'offen':'abgeschlossen'}</span></div><div class="small muted">${x.invoiceCount} Beleg(e) · offen ${money(x.currentOpen)}</div></div>`).join('')||'<div class="muted">Noch kein Lauf.</div>';document.querySelectorAll('.run').forEach(e=>e.onclick=()=>loadRun(Number(e.dataset.id)));return runs}
function projectDesignation(p){return [p.title||'Auftrag',p.address||[p.street,[p.postalCode,p.city].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}
function openVies(){window.open('https://ec.europa.eu/taxation_customs/vies/?locale=de','_blank','noopener')}
async function findCustomerUid(targetId,silent=false){const target=$(targetId);if(!target)return null;const customerIndex=selectedRun?.customer_index??selectedProject?.customerIndex??saleSelectedCustomer?.customerIndex,queries=[selectedRun?.customer_company,selectedRun?.customer_name,selectedProject?.company,selectedProject?.customer,saleSelectedCustomer?.company,saleSelectedCustomer?.name].map(x=>String(x||'').trim()).filter((x,i,a)=>x.length>=2&&a.indexOf(x)===i);for(const query of queries){const d=await api('/api/outgoing/customer-search?q='+encodeURIComponent(query)),rows=(d.customers||[]).filter(row=>String(row.customerUid||'').trim()),exact=rows.find(row=>customerIndex!=null&&String(row.customerIndex)===String(customerIndex)),match=exact||(rows.length===1?rows[0]:null);if(!match)continue;target.value=String(match.customerUid||'').trim().toUpperCase();target.dispatchEvent(new Event('input',{bubbles:true}));if(!silent)msg('Kunden-UID '+target.value+' aus WinWorker übernommen.');return match}if(!silent)msg('In den WinWorker-Stammdaten wurde keine eindeutige UID gefunden.',true);return null}
function showRun(){const p=selectedProject;$('runLabel').value=projectDesignation(p);$('runUid').value=p.customerUid||p.vatId||'';$('runCompany').value=p.company||'';$('runName').value=p.customer||[p.firstName,p.lastName].filter(Boolean).join(' ');$('runStreet').value=p.street||'';$('runPostal').value=p.postalCode||'';$('runCity').value=p.city||'';$('runCountry').value='Österreich';open('runModal');if(!$('runUid').value)findCustomerUid('runUid',true)}
async function saveRun(){const p=selectedProject,d=await api('/api/outgoing/runs',{method:'POST',body:JSON.stringify({projectIndex:p.projectIndex,projectNumber:p.projectNumber,customerIndex:p.customerIndex,projectTitle:p.title,label:$('runLabel').value,customerUid:$('runUid').value,company:$('runCompany').value,customerName:$('runName').value,street:$('runStreet').value,postalCode:$('runPostal').value,city:$('runCity').value,country:$('runCountry').value})});close('runModal');await loadRuns();await loadRun(d.run.id);if(linkedProgressProposal())await openProgressProposal();else if(linkedRegiePreset().available&&linkedInvoiceAction())await createLinkedRegieDraft(linkedInvoiceAction())}
function showNewInvoiceChoice(){open('newInvoiceModal')}
function chooseProjectInvoice(){close('newInvoiceModal');$('search').focus();$('search').scrollIntoView({behavior:'smooth',block:'center'});msg('Baustelle suchen und anschließend den Rechnungslauf öffnen.')}
function showSaleInvoice(){close('newInvoiceModal');saleSelectedCustomer=null;for(const id of ['saleSearch','saleCustomer','saleFirstName','saleLastName','saleStreet','salePostal','saleCity','saleSubject'])$(id).value='';$('saleResults').innerHTML='<span class="muted">Bestehenden WW-Kunden auswählen oder die Adresse darunter neu eingeben.</span>';$('saleCountry').value='Österreich';open('saleModal');$('saleSearch').focus()}
function selectSaleCustomer(c){saleSelectedCustomer=c;$('saleCustomer').value=c.company||'';$('saleFirstName').value=c.firstName||'';$('saleLastName').value=c.lastName||c.name||'';$('saleStreet').value=c.street||'';$('salePostal').value=c.postalCode||'';$('saleCity').value=c.city||'';$('saleCountry').value=c.country||'Österreich';$('saleResults').innerHTML=`<div class="project active"><strong>✓ ${esc(c.company||c.name)}</strong><div class="small muted">${esc(c.address||[c.street,[c.postalCode,c.city].filter(Boolean).join(' ')].filter(Boolean).join(', '))}${c.customerNumber?' · KdNr '+esc(c.customerNumber):''}</div></div>`}
async function searchSaleCustomer(){const q=$('saleSearch').value.trim(),host=$('saleResults');if(q.length<2){host.innerHTML='<span class="muted">Bitte mindestens zwei Zeichen eingeben.</span>';return}host.innerHTML='<span class="muted">WinWorker-Kunden werden gesucht …</span>';const d=await api('/api/outgoing/customer-search?q='+encodeURIComponent(q)),rows=d.customers||[];host.innerHTML=rows.length?rows.map((c,i)=>`<button type="button" class="project" data-sale-customer="${i}" style="display:block;width:100%;text-align:left"><strong>${esc(c.company||c.name)}</strong><div class="small muted">${esc(c.address||[c.street,[c.postalCode,c.city].filter(Boolean).join(' ')].filter(Boolean).join(', '))}${c.customerNumber?' · KdNr '+esc(c.customerNumber):''}</div></button>`).join(''):'<span class="muted">Kein WW-Kunde gefunden. Adresse bitte darunter eingeben.</span>';host.querySelectorAll('[data-sale-customer]').forEach(b=>b.onclick=()=>selectSaleCustomer(rows[Number(b.dataset.saleCustomer)]))}
async function saveSaleInvoice(){const subject=$('saleSubject').value.trim()||'Verkauf',customerName=[$('saleFirstName').value.trim(),$('saleLastName').value.trim()].filter(Boolean).join(' ');selectedProject=null;const d=await api('/api/outgoing/runs',{method:'POST',body:JSON.stringify({projectIndex:null,projectNumber:'',customerIndex:saleSelectedCustomer?.customerIndex||null,projectTitle:'',label:subject,customerUid:saleSelectedCustomer?.customerUid||'',company:$('saleCustomer').value,customerName,street:$('saleStreet').value,postalCode:$('salePostal').value,city:$('saleCity').value,country:$('saleCountry').value})});close('saleModal');await loadRun(d.run.id);editInvoice(null);$('invKind').value='RE';$('invKind').dispatchEvent(new Event('change'));$('subject').value=subject;const firstDescription=$('lineRows')?.querySelector('[data-f="description"]');if(firstDescription){firstDescription.value='';firstDescription.placeholder='Material suchen …';firstDescription.dispatchEvent(new Event('input',{bubbles:true}))}msg('Verkaufsrechnung angelegt – Material suchen, Menge prüfen und speichern.')}
async function loadRun(id){const d=await api('/api/outgoing/runs/'+id);selectedRun=d.run;if(selectedRun.project_index==null&&!selectedRun.project_number){selectedProject=null;document.querySelectorAll('.project').forEach(x=>x.classList.remove('active'));$('runs').innerHTML='<div class="muted">Einzelverkauf ohne Baustelle.</div>'}else if(!selectedProject)selectedProject={projectIndex:selectedRun.project_index,projectNumber:selectedRun.project_number,title:selectedRun.project_title||selectedRun.label,company:selectedRun.customer_company,customer:selectedRun.customer_name,address:[selectedRun.customer_street,[selectedRun.customer_postal_code,selectedRun.customer_city].filter(Boolean).join(' ')].filter(Boolean).join(', ')};editing=editing?(selectedRun.invoices||[]).find(x=>x.id===editing.id)||null:null;$('empty').classList.add('hide');$('workspace').classList.remove('hide');renderRun();await loadRuns()}
function renderRun(){const r=selectedRun,draft=(r.invoices||[]).find(x=>x.status==='draft'),nextTr=(r.invoices||[]).filter(x=>x.kind==='TR'&&x.status==='issued').length+1,isSale=r.project_index==null&&!r.project_number;$('workspace').innerHTML=`<div class="card"><div class="head"><div><h2>${esc(r.label)}</h2><div id="runRecipientMeta" class="muted">${esc(runMeta(r))}</div></div><div class="row"><button id="editRecipient" class="ghost">Adresse ändern</button><span class="pill ${r.status}">${r.status==='open'?'offen':'abgeschlossen'}</span></div></div><div class="summary"><div>Rechnungsstand<strong>${money(r.currentGross)}</strong></div><div>Zahlungen<strong>${money(r.paidGross)}</strong></div><div>Offen<strong>${money(r.currentOpen)}</strong></div><div>Belege<strong>${r.invoiceCount}</strong></div></div><div class="row">${r.status==='open'&&!r.label.startsWith('WW-Altbestand')?`<button id="newInvoice" class="primary">${draft?'Entwurf bearbeiten':isSale?'Rechnung erstellen':nextTr+'. TR / Rechnung erstellen'}</button>`:''}<button id="newPayment" class="good">Zahlung im Bankabgleich zuordnen</button></div></div><div class="card section"><h3>Rechnungen</h3><div id="invoiceList">${invoiceList(r.invoices)}</div><div id="quickView"></div></div><div class="card section"><h3>Zahlungen</h3>${paymentList(r.payments)}</div><div id="editor"></div>`;$('editRecipient').onclick=showRecipient;$('newInvoice')?.addEventListener('click',()=>{editInvoice(draft||null);if(isSale&&!draft){$('invKind').value='RE';$('invKind').dispatchEvent(new Event('change'))}});$('newPayment').onclick=showPayment;wireInvoices()}
function showRecipient(){const r=selectedRun,canUpdateMaster=/^\d{1,12}$/.test(String(r.project_number||'').trim());$('addressCompany').value=r.customer_company||'';$('addressName').value=r.customer_name||'';$('addressStreet').value=r.customer_street||'';$('addressPostal').value=r.customer_postal_code||'';$('addressCity').value=r.customer_city||'';$('addressCountry').value=r.customer_country||'Österreich';$('addressUid').value=r.customer_uid||'';$('addressUpdateMaster').checked=false;$('addressMasterOption').classList.toggle('hide',!canUpdateMaster);open('addressModal');$('addressCompany').focus()}
async function saveRecipient(){const address={street:$('addressStreet').value.trim(),postalCode:$('addressPostal').value.trim(),city:$('addressCity').value.trim()},projectNumber=String(selectedRun.project_number||'').trim(),updateMaster=$('addressUpdateMaster').checked&&/^\d{1,12}$/.test(projectNumber),editorOpen=!!$('editorTitle');const d=await api('/api/outgoing/runs/'+selectedRun.id+'/recipient',{method:'PUT',body:JSON.stringify({label:selectedRun.label,company:$('addressCompany').value,customerName:$('addressName').value,street:address.street,postalCode:address.postalCode,city:address.city,country:$('addressCountry').value,customerUid:$('addressUid').value})});close('addressModal');selectedRun=d.run;let masterUpdated=false,masterError='';if(updateMaster){try{await api('/api/outgoing/projects/'+encodeURIComponent(projectNumber)+'/billing-address',{method:'PUT',body:JSON.stringify(address)});masterUpdated=true}catch(error){masterError=error.message}}if(editorOpen){const block=$('invoiceRecipientBlock');if(block)block.outerHTML=invoiceRecipientBlock(selectedRun);$('editorEditRecipient').onclick=showRecipient;const meta=$('runRecipientMeta');if(meta)meta.textContent=runMeta(selectedRun)}else renderRun();if(masterError)msg('Rechnungsempfänger gespeichert. Stammdaten konnten nicht geändert werden: '+masterError,true);else msg(masterUpdated?'Rechnungsempfänger und Baustellenadresse gespeichert.':'Rechnungsempfänger gespeichert. Die PDF verwendet jetzt genau diese Anschrift.')}
function decodeLinkedToken(value){try{const token=String(value||'').replace(/-/g,'+').replace(/_/g,'/');return JSON.parse(decodeURIComponent(escape(atob(token+'==='.slice((token.length+3)%4)))))}catch{return null}}
function linkedProjectContext(){const q=new URLSearchParams(location.search),data=decodeLinkedToken(q.get('projectContext'));if(!data||!data.projectNumber)return null;return {...data,projectIndex:data.projectIndex??null,address:data.address||[data.street,[data.postalCode,data.city].filter(Boolean).join(' ')].filter(Boolean).join(', ')}}
function linkedRegiePreset(){const q=new URLSearchParams(location.search),hours=Number(q.get('regieHours')||0),labor=Number(q.get('laborTotal')||0),material=Number(q.get('materialTotal')||0),detail=decodeLinkedToken(q.get('regieDetail'))||{days:[]},mode=q.get('regieMode')==='days'?'days':'summary';return {hours,labor,material,mode,days:Array.isArray(detail.days)?detail.days:[],available:(Array.isArray(detail.days)&&detail.days.length>0)||hours>0||labor>0||material>0}}
function linkedInvoiceAction(){const value=String(new URLSearchParams(location.search).get('action')||'').toUpperCase();return ['TR','SR','RE','GS'].includes(value)?value:''}
async function ensureRunForLinkedAction(){if(selectedRun)return true;if(!selectedProject)return false;const query=selectedProject.projectIndex!=null?'projectIndex='+encodeURIComponent(selectedProject.projectIndex):'projectNumber='+encodeURIComponent(selectedProject.projectNumber),d=await api('/api/outgoing/runs?'+query),runs=d.runs||[];if(runs.length){await loadRun(Number(runs[0].id));return true}showRun();msg('Bitte den vorausgefüllten Rechnungslauf prüfen und anlegen. Danach wird die Regierechnung automatisch vorbereitet.');return false}
function openCorrectionDraft(invoice){if(!invoice||invoice.status!=='issued'||!['TR','SR','RE'].includes(String(invoice.kind||'').toUpperCase())){msg('Für eine Gutschrift wird zuerst eine ausgestellte Rechnung benötigt.',true);return false}correctionTarget=Number(invoice.id);$('correctionKind').value='GS';$('correctionDate').value=today();$('creditGross').value='';$('correctionReason').value='';$('creditGrossLabel').classList.remove('hide');$('correctionTargetText').textContent=`Gutschrift zu ${invoice.invoice_number||'Rechnung'} · ${money(invoice.increment_gross)}`;open('correctionModal');return true}
function linkedProgressProposal(){if(!location.hash.startsWith('#krb='))return null;try{return JSON.parse(decodeURIComponent(location.hash.slice(5)))}catch{throw new Error('Abrechnungsvorschlag ist nicht lesbar. Bitte neu öffnen.')}}
async function openProgressProposal(){const proposal=linkedProgressProposal();if(!proposal)return false;if(!selectedRun||String(selectedRun.project_number)!==String(proposal.jobId))throw new Error('Bitte den Rechnungslauf der verlinkten Baustelle auswählen.');await ensureRunForKind(String(proposal.kind||'TR').toUpperCase());const result=await api('/api/outgoing/progress-preview',{method:'POST',body:JSON.stringify({runId:selectedRun.id,proposal})});editInvoice(null,result.preset);if(result.preset?.notes&&$('notes'))$('notes').value=result.preset.notes;msg('Geprüfter Vorschlag übernommen. Bitte Positionen prüfen und den Entwurf speichern.');return true}
async function startLinkedInvoiceAction(action,invoiceId=0){if(!await ensureRunForLinkedAction())return;if(linkedProgressProposal()){await openProgressProposal();return}if(linkedRegiePreset().available){await createLinkedRegieDraft(action);return}if(action==='GS'){const issued=(selectedRun.invoices||[]).filter(row=>row.status==='issued'&&['TR','SR','RE'].includes(String(row.kind||'').toUpperCase())).sort((a,b)=>String(a.issue_date||'').localeCompare(String(b.issue_date||''))||Number(a.id)-Number(b.id)),target=issued.find(row=>Number(row.id)===Number(invoiceId))||issued.at(-1);openCorrectionDraft(target);return}const draft=(selectedRun.invoices||[]).find(row=>row.status==='draft');if(draft){editInvoice(draft);msg('Der vorhandene Entwurf wurde geöffnet. Bitte diesen zuerst fertigstellen oder löschen.');requestAnimationFrame(()=>$('editorTitle')?.scrollIntoView({behavior:'smooth',block:'start'}));return}await startInvoiceKind(action);requestAnimationFrame(()=>$('editorTitle')?.scrollIntoView({behavior:'smooth',block:'start'}))}
async function ensureRunForKind(kind){if(kind!=='RE'||!(selectedRun?.invoices||[]).some(x=>x.status==='issued'))return selectedRun;const source=selectedRun,d=await api('/api/outgoing/runs',{method:'POST',body:JSON.stringify({projectIndex:source.project_index,projectNumber:source.project_number,customerIndex:source.customer_index,projectTitle:source.project_title,label:`${source.project_title||source.label} · Extra-Rechnung`,customerUid:source.customer_uid,company:source.customer_company,customerName:source.customer_name,street:source.customer_street,postalCode:source.customer_postal_code,city:source.customer_city,country:source.customer_country})});await loadRun(d.run.id);return selectedRun}
async function createLinkedRegieDraft(kind){const isExtra=kind==='RE'&&(selectedRun?.invoices||[]).some(x=>x.status==='issued');await ensureRunForKind(kind);const p=linkedRegiePreset(),result=await api('/api/outgoing/regie-preview',{method:'POST',body:JSON.stringify({runId:selectedRun.id,kind,mode:p.mode,hours:p.hours,labor:p.labor,material:p.material,days:p.days})});editInvoice(null,result.preset);if($('serviceFrom'))$('serviceFrom').value=result.preset.serviceFrom||today();if($('serviceTo'))$('serviceTo').value=result.preset.serviceTo||today();if($('subject'))$('subject').value=(isExtra?'Extra-Rechnung · ':'')+'Regiearbeiten · '+selectedRun.label;if($('notes'))$('notes').value=result.preset.notes||'';msg(p.mode==='summary'?'Regierechnung zusammengefasst vorbereitet. Die PDF-Beilage wird automatisch angeschlossen.':'Regierechnung mit Einzeltagen vorbereitet. Bitte Positionen prüfen.');requestAnimationFrame(()=>$('editorTitle')?.scrollIntoView({behavior:'smooth',block:'start'}))}
async function startInvoiceKind(kind){const isExtra=kind==='RE'&&(selectedRun?.invoices||[]).some(x=>x.status==='issued');await ensureRunForKind(kind);editInvoice(null);const select=$('invKind');if(select){select.value=kind;select.onchange?.()}if(isExtra){$('subject').value='Extra-Rechnung · Handwerker / Material';$('notes').value='Zusätzliche, der Baustelle zugeordnete Leistung.'}}
function invoiceKindButtons(action){const issued=(selectedRun?.invoices||[]).filter(x=>x.status==='issued'),trCount=issued.filter(x=>x.kind==='TR').length,choices=trCount?[['TR',`${trCount+1}. TR`],['SR','SR'],['RE','Extra-Rechnung']]:[['TR','1. TR'],['RE','Rechnung']];return choices.map(([kind,label])=>{const b=document.createElement('button');b.className=kind==='TR'?'primary':kind==='SR'?'danger':'ghost';b.textContent=label;b.onclick=()=>Promise.resolve(action(kind)).catch(e=>msg(e.message,true));return b})}
function showRegieKindChoice(){const box=$('invoiceKindChoices');box.innerHTML='';for(const b of invoiceKindButtons(async kind=>{close('invoiceKindModal');await createLinkedRegieDraft(kind)}))box.append(b);open('invoiceKindModal')}
function addInvoiceKindButtons(){const original=$('newInvoice'),draft=(selectedRun?.invoices||[]).find(x=>x.status==='draft'),row=original?.parentElement;if(!original||draft||!row)return;original.remove();const anchor=$('newPayment');for(const button of invoiceKindButtons(startInvoiceKind))row.insertBefore(button,anchor)}
const renderRunBase=renderRun;renderRun=function(){renderRunBase();addInvoiceKindButtons();const preset=linkedRegiePreset(),draft=(selectedRun?.invoices||[]).find(x=>x.status==='draft'),row=document.querySelector('#workspace>.card .row');if(!preset.available||draft||!row||selectedRun.status!=='open')return;const button=document.createElement('button');button.id='useRegieData';button.className='good';button.textContent='Regiedaten übernehmen';button.onclick=showRegieKindChoice;row.prepend(button)};
function invoiceList(xs){let tr=0,lastTr=(xs||[]).filter(x=>x.kind==='TR'&&x.status==='issued').sort((a,b)=>String(a.issue_date||'').localeCompare(String(b.issue_date||''))||Number(a.id)-Number(b.id)).at(-1)?.id;return (xs||[]).map(x=>{const label=x.kind==='TR'?`${++tr}. Teilrechnung`:({SR:'Schlussrechnung',RE:'Extra-Rechnung',ST:'Stornorechnung',GS:'Gutschrift'})[x.kind],ww=x.source==='WW',copy=x.status==='issued'&&!ww&&(x.kind==='RE'||(x.kind==='TR'&&selectedRun.status==='open'&&x.id===lastTr))?`<button class="ghost" data-copy="${x.id}">${x.kind==='TR'?'Als nächste TR kopieren':'Als neue Rechnung kopieren'}</button>`:'';return `<div class="invoice"><div class="head"><div><strong>${esc(x.invoice_number||'Entwurf')} · ${esc(label)}</strong><div class="small muted">${esc(x.issue_date)} · ${money(x.increment_gross)}${x.revisionNo?' · Version '+(x.revisionNo+1):''}${ww?' · aus WinWorker':''}</div></div><span class="pill ${x.status==='draft'?'open':'closed'}">${x.status==='draft'?'Entwurf':'ausgestellt'}</span></div><div class="row"><button data-quick="${x.id}">Schnellansicht</button><button data-preview="${x.id}">Vorschau</button>${copy}${ww?'<span class="small muted">Originalbeleg aus WW</span>':`${['TR','SR','RE'].includes(x.kind)?`<button data-edit="${x.id}" data-issued="${x.status==='issued'?'1':'0'}">${x.status==='issued'?'Ändern':'Bearbeiten'}</button>`:''}${x.status==='draft'?`<button class="good" data-issue="${x.id}">Abschließen</button>${canDeleteDraft(x)?`<button class="danger" data-delete-draft="${x.id}">Entwurf löschen</button>`:''}`:`<button class="danger" data-correct="${x.id}">Storno / Gutschrift</button>`}`}</div></div>`}).join('')||'<div class="muted">Noch keine Rechnung.</div>'}
function paymentList(xs){return (xs||[]).map((x,i)=>`<div class="payment head"><div><strong>${i+1}. Zahlung · ${esc(x.paymentDate)}</strong><div class="small muted">${esc(x.reference)}</div></div><strong>${money(x.gross)}</strong></div>`).join('')||'<div class="muted">Noch keine Zahlung gebucht.</div>'}
function quickInvoice(id,showPdf=false){const x=(selectedRun.invoices||[]).find(row=>row.id===Number(id));if(!x)return;const payments=(selectedRun.payments||[]).filter(p=>Number(p.invoiceId)===Number(x.id)),paid=payments.reduce((s,p)=>s+Number(p.gross||0),0),openGross=Math.max(0,Number(x.increment_gross||0)-paid),trNo=x.kind==='TR'?(selectedRun.invoices||[]).filter(row=>row.kind==='TR'&&row.status!=='cancelled').findIndex(row=>row.id===x.id)+1:0,label=x.kind==='TR'?`${trNo}. Teilrechnung`:({SR:'Schlussrechnung',RE:'Rechnung',ST:'Stornorechnung',GS:'Gutschrift'})[x.kind]||x.kind,pdfUrl=`/api/outgoing/invoices/${x.id}/${x.status==='draft'?'preview.pdf':'source-pdf'}`,appendix=x.progressBilling?.regieBillingMode==='summary'?`<a href="/api/outgoing/invoices/${x.id}/regie-summary.pdf" target="_blank"><button>Regie-PDF-Beilage öffnen</button></a>`:'',lines=(x.lines||[]).map((line,i)=>`<tr><td>${i+1}</td><td>${esc(line.description)}</td><td>${esc(line.quantity)} ${esc(line.unit)}</td><td>${money(line.net)}</td></tr>`).join(''),paymentRows=payments.map(p=>`${esc(p.paymentDate)} · ${money(p.gross)} · ${esc(p.reference||p.source)}`).join('<br>');$('quickView').innerHTML=`<div class="quick-view card"><div class="head"><div><h3>${esc(x.invoice_number||'Entwurf')} · ${esc(label)}</h3><div class="small muted">${esc(x.issue_date)} · Leistung ${esc(x.service_from)} bis ${esc(x.service_to)} · ${esc(x.source==='WW'?'WinWorker':'KRISTINE')}</div></div><button id="quickClose">×</button></div><div class="summary"><div>Netto<strong>${money(x.increment_net)}</strong></div><div>USt<strong>${money(x.increment_vat)}</strong></div><div>Brutto<strong>${money(x.increment_gross)}</strong></div><div>Bezahlt / offen<strong>${money(paid)} / ${money(openGross)}</strong></div></div><table class="quick-lines"><thead><tr><th>Pos.</th><th>Leistung</th><th>Menge</th><th>Betrag netto</th></tr></thead><tbody>${lines||'<tr><td colspan="4" class="muted">Keine Positionen gespeichert.</td></tr>'}</tbody></table>${paymentRows?`<div class="section"><strong>Zahlungen</strong><div class="small muted">${paymentRows}</div></div>`:''}<div class="row section"><button id="quickPreview">Vorschau einblenden</button><a href="${pdfUrl}" target="_blank"><button>PDF separat öffnen</button></a>${appendix}</div>${showPdf?`<iframe class="invoice-preview" title="Vorschau ${esc(x.invoice_number||'Rechnung')}" src="${pdfUrl}"></iframe>`:''}</div>`;$('quickClose').onclick=()=>{$('quickView').innerHTML=''};$('quickPreview').onclick=()=>quickInvoice(id,true);$('quickView').scrollIntoView({behavior:'smooth',block:'nearest'})}
async function loadEmbeddedPreview(){const frame=document.querySelector('.invoice-preview');if(!frame)return;const match=frame.src.match(/\/api\/outgoing\/invoices\/(\d+)\//);if(!match)return;const image=document.createElement('img');image.className='invoice-preview';image.alt='Rechnungsvorschau';image.style.height='auto';image.style.objectFit='contain';image.src='/api/outgoing/invoices/'+match[1]+'/preview.png?t='+Date.now();image.onerror=()=>image.replaceWith(Object.assign(document.createElement('div'),{className:'card muted',textContent:'Rechnungsvorschau konnte nicht geladen werden.'}));frame.replaceWith(image)}
function decorateLineDiscounts(id){const invoice=(selectedRun?.invoices||[]).find(row=>row.id===Number(id)),rows=document.querySelectorAll('.quick-lines tbody tr');(invoice?.lines||[]).forEach((line,index)=>{const discount=Number(line.discount_percent||0),cell=rows[index]?.lastElementChild;if(!cell||discount<=0)return;const before=Number(line.quantity||0)*Number(line.unit_price||0),percent=new Intl.NumberFormat('de-AT',{maximumFractionDigits:2}).format(discount);cell.innerHTML=`<span class="small muted">${money(before)} · − ${percent} %</span><br><strong>${money(line.net)}</strong>`})}
async function insertMaterialAtSummary(invoiceId,summaryIndex){const x=(selectedRun?.invoices||[]).find(row=>row.id===Number(invoiceId));if(!x||x.status!=='draft')return;const lines=(x.lines||[]).map(row=>({description:row.description||'',quantity:Number(row.quantity||0),unit:row.unit||'',unitPrice:Number(row.unit_price||0),discountPercent:Number(row.discount_percent||0)})),start=Math.max(0,lines.slice(0,summaryIndex).map(row=>String(row.unit).toUpperCase()).lastIndexOf('TAG')),group=lines.slice(start,summaryIndex),markers=['TAG','BAUTEIL','ARBEIT','MATERIAL','SUMME'],labor=['STD','STD.','H','H.'],hasMaterial=group.some(row=>String(row.unit).toUpperCase()==='MATERIAL'||(!markers.includes(String(row.unit).toUpperCase())&&!labor.includes(String(row.unit).toUpperCase()))),added=[];if(!hasMaterial)added.push({description:'Material',quantity:0,unit:'MATERIAL',unitPrice:0,discountPercent:0});added.push({description:'Neues Material',quantity:1,unit:'Stk',unitPrice:0,discountPercent:0});lines.splice(summaryIndex,0,...added);const d=await api('/api/outgoing/invoices/'+x.id,{method:'PUT',body:JSON.stringify({runId:x.run_id,kind:x.kind,issueDate:x.issue_date,dueDate:x.due_date,serviceFrom:x.service_from,serviceTo:x.service_to,taxMode:x.tax_mode,recipientUid:x.recipient_uid,retentionPercent:x.retention_percent,discountPercent:x.discount_percent,cashDiscountPercent:x.cash_discount_percent,cashDiscountUntil:x.cash_discount_until,subject:x.subject,notes:x.notes,lines})});await loadRun(x.run_id);editInvoice(d.invoice);msg('Materialzeile eingefügt – bitte Bezeichnung, Menge und Preis ausfüllen.')}
function wireQuickMaterial(id){const invoice=(selectedRun?.invoices||[]).find(row=>row.id===Number(id));if(!invoice||invoice.status!=='draft')return;const rows=[...document.querySelectorAll('.quick-lines tbody tr')];(invoice.lines||[]).forEach((line,index)=>{if(String(line.unit||'').toUpperCase()!=='SUMME'||!rows[index])return;const edit=document.createElement('button');edit.className='ghost';edit.style.marginLeft='10px';edit.textContent='Bericht bearbeiten';edit.onclick=()=>{editInvoice(invoice);$('editor')?.scrollIntoView({behavior:'smooth',block:'start'})};const button=document.createElement('button');button.className='good';button.style.marginLeft='6px';button.textContent='+ Material';button.onclick=()=>insertMaterialAtSummary(invoice.id,index).catch(e=>msg(e.message,true));rows[index].children[1]?.append(edit,button)})}
const quickInvoiceWithDirectPdf=quickInvoice;quickInvoice=function(id,showPdf=false){quickInvoiceWithDirectPdf(id,showPdf);decorateLineDiscounts(id);wireQuickMaterial(id);if(showPdf)loadEmbeddedPreview()};
async function copyInvoice(id){const source=(selectedRun?.invoices||[]).find(x=>x.id===Number(id));if(!source)return;const partial=source.kind==='TR',existing=(selectedRun.invoices||[]).find(x=>x.status==='draft');if(partial&&existing&&existing.kind!=='TR'){msg('Ein anderer Entwurf ist vorhanden. Bitte diesen zuerst fertigstellen.',true);return}const question=partial?`${source.invoice_number||'Teilrechnung'} als nächste Teilrechnung im selben Lauf kopieren? ${existing?'Der vorhandene Entwurf wird dabei ersetzt. ':''}Die ausgestellte Rechnung bleibt unverändert.`:`Rechnung ${source.invoice_number||''} als neuen, unabhängigen Entwurf kopieren? Die alte Rechnung bleibt unverändert.`;if(!confirm(question))return;try{const d=await api('/api/outgoing/invoices/'+id+'/copy',{method:'POST',body:JSON.stringify(partial?{replaceDraftId:existing?.id||null}:{})});await loadRun(d.run.id);const draft=(selectedRun.invoices||[]).find(x=>x.id===Number(d.invoice.id));editInvoice(draft||d.invoice);$('editor')?.scrollIntoView({behavior:'smooth',block:'start'});loadRecent().catch(()=>{});msg(partial?'Teilrechnung kopiert – kumulierte Beträge anpassen und Vorschau prüfen.':'Rechnung kopiert – bitte Datum, Mengen und Positionen prüfen.')}catch(e){msg(e.message,true)}}
function canDeleteDraft(x){return x?.status==='draft'&&!x.invoice_number&&!x.issued_at&&x.source!=='WW'&&!x.revisionNo}
async function deleteInvoiceDraft(invoiceId){if(!confirm('Diesen noch nicht ausgestellten Entwurf löschen? Danach kannst du zuerst eine TR und anschließend die SR erstellen.'))return;try{const d=await api('/api/outgoing/invoices/'+invoiceId,{method:'DELETE'});if(editing?.id===invoiceId){editing=null;$('editor').innerHTML=''}await loadRun(d.runId);msg('Entwurf gelöscht. Du kannst jetzt eine neue Rechnung erstellen.')}catch(e){msg(e.message,true)}}
function wireInvoices(){document.querySelectorAll('[data-delete-draft]').forEach(b=>b.onclick=()=>deleteInvoiceDraft(Number(b.dataset.deleteDraft)));document.querySelectorAll('[data-quick]').forEach(b=>b.onclick=()=>quickInvoice(Number(b.dataset.quick),false));document.querySelectorAll('[data-preview]').forEach(b=>b.onclick=()=>quickInvoice(Number(b.dataset.preview),true));document.querySelectorAll('[data-copy]').forEach(b=>b.onclick=()=>copyInvoice(Number(b.dataset.copy)));document.querySelectorAll('[data-edit]').forEach(b=>b.onclick=async()=>{try{let x=selectedRun.invoices.find(x=>x.id===Number(b.dataset.edit));if(b.dataset.issued==='1'){if(!confirm('Ausgestellte Rechnung als neue Version öffnen? Die bisherige Version bleibt archiviert.'))return;const d=await api('/api/outgoing/invoices/'+x.id+'/revision',{method:'POST',body:'{}'});x=d.invoice;await loadRun(selectedRun.id)}editInvoice(x)}catch(e){msg(e.message,true)}});document.querySelectorAll('[data-issue]').forEach(b=>b.onclick=()=>issueInvoice(Number(b.dataset.issue)));document.querySelectorAll('[data-correct]').forEach(b=>b.onclick=()=>openCorrectionDraft((selectedRun.invoices||[]).find(x=>Number(x.id)===Number(b.dataset.correct))))}
let mailInvoiceId=null,mailInitialTo='';async function showInvoiceMail(id){const x=(selectedRun?.invoices||[]).find(row=>row.id===Number(id));if(!x)return;mailInvoiceId=x.id;const projectLabel=String(x.subject||selectedRun.project_title||selectedRun.label||'').replace(/\s*·\s*aus WinWorker fortgeführt\s*$/i,'').trim(),projectNumber=String(selectedRun.project_number||'').trim();$('mailTo').value=selectedRun.customer_email||'';$('mailCc').value='';$('mailSubject').value=`${x.kind==='TR'?'Teilrechnung':'Rechnung'} ${x.invoice_number||''} · ${projectLabel}`;$('mailText').value=x.kind==='TR'?`Guten Tag,\n\nim Anhang erhalten Sie unsere Teilrechnung ${x.invoice_number||''} für die bisher erbrachten Leistungen beim Projekt ${projectLabel}.\n\nSollte etwas unklar oder noch offen sein, melden Sie sich bitte jederzeit bei uns. Wir kümmern uns gerne darum.`:`Guten Tag,\n\nvielen Dank, dass wir für Sie arbeiten durften.\n\nIm Anhang erhalten Sie unsere Rechnung ${x.invoice_number||''} zum Projekt ${projectLabel}. Sollte etwas unklar oder noch offen sein, melden Sie sich bitte jederzeit bei uns. Wir kümmern uns gerne darum.`;open('mailModal');if(projectNumber){try{const d=await api('/api/outgoing/project-mail-recipients?projectNumber='+encodeURIComponent(projectNumber)),masterTo=(d.to||[]).join(', ');if(masterTo)$('mailTo').value=masterTo;$('mailCc').value=(d.cc||[]).join(', ');if(!$('mailTo').value)msg('Für die angekreuzten Empfänger ist keine E-Mail-Adresse gespeichert.',true)}catch(e){if(!$('mailTo').value)msg('E-Mail-Adressen aus den Stammdaten konnten nicht geladen werden: '+e.message,true)}}else if(!$('mailTo').value)msg('Für diesen Kunden ist noch keine E-Mail-Adresse gespeichert.',true);mailInitialTo=$('mailTo').value.trim()}
async function rememberMailRecipient(){const value=$('mailTo').value.trim();if(!value||value===mailInitialTo)return;if(!confirm('Diese E-Mail-Adresse beim Kunden speichern?'))return;try{const d=await api('/api/outgoing/runs/'+selectedRun.id+'/customer-email',{method:'PUT',body:JSON.stringify({email:value})});selectedRun=d.run;mailInitialTo=value;msg('E-Mail-Adresse beim Kunden gespeichert.')}catch(e){msg('E-Mail-Adresse konnte nicht gespeichert werden: '+e.message,true)}}
async function sendInvoiceMail(){const button=$('mailSend');button.disabled=true;try{await rememberMailRecipient();const d=await api('/api/outgoing/invoices/'+mailInvoiceId+'/send-email',{method:'POST',body:JSON.stringify({to:$('mailTo').value,cc:$('mailCc').value,subject:$('mailSubject').value,message:$('mailText').value})});close('mailModal');msg(`Rechnung ${d.invoiceNumber} wurde versendet.`)}catch(e){msg(e.message,true)}finally{button.disabled=false}}
async function openInvoiceInOutlook(){const button=$('mailOutlook');button.disabled=true;try{await rememberMailRecipient();const d=await api('/api/outgoing/invoices/'+mailInvoiceId+'/open-outlook',{method:'POST',body:JSON.stringify({to:$('mailTo').value,cc:$('mailCc').value,subject:$('mailSubject').value,message:$('mailText').value})});const link=document.createElement('a');link.href=d.downloadUrl;link.download='';document.body.appendChild(link);link.click();link.remove();close('mailModal');msg(`Outlook-Entwurf für Rechnung ${d.invoiceNumber} wurde heruntergeladen. Bitte den Download öffnen.`)}catch(e){msg(e.message,true)}finally{button.disabled=false}}
const wireInvoicesBase=wireInvoices;wireInvoices=function(){wireInvoicesBase();document.querySelectorAll('.invoice').forEach((card,index)=>{const invoice=(selectedRun?.invoices||[])[index],row=card.querySelector('.row');if(!invoice||invoice.status!=='issued'||!row)return;const pdf=document.createElement('button');pdf.textContent='PDF öffnen';pdf.onclick=()=>window.open('/api/outgoing/invoices/'+invoice.id+'/source-pdf','_blank');const button=document.createElement('button');button.className='good';button.textContent='Per E-Mail senden';button.onclick=()=>showInvoiceMail(invoice.id);row.append(pdf,button)})};
function dateControl(id,label,value){return `<label>${label}<div class="date-control"><button type="button" data-date-minus="${id}">−</button><input id="${id}" type="date" value="${esc(value||today())}"><button type="button" data-date-plus="${id}">+</button></div></label>`}
function setupServicePeriod(x,preset){
 const from=$('serviceFrom'),to=$('serviceTo'),runId=selectedRun.id,original=[from.value,to.value];
 const button=document.createElement('button');button.type='button';button.textContent='Baustellenzeitraum übernehmen';to.closest('label').after(button);
 let edited=false;for(const field of [from,to]){field.addEventListener('input',()=>edited=true);field.addEventListener('change',()=>edited=true)}
 const apply=async manual=>{try{button.disabled=true;const d=await api('/api/outgoing/runs/'+runId+'/service-period');if(selectedRun?.id!==runId||$('serviceFrom')!==from)return;const p=d.period;if(!p?.serviceFrom){if(manual)msg('Keine Arbeitstage für diese Baustelle vorhanden.',true);return}if(manual||(!edited&&from.value===original[0]&&to.value===original[1])){from.value=p.serviceFrom;to.value=p.serviceTo;button.title=p.workdays+' erfasste Arbeitstage · WW + Kristine'}}catch(e){if(manual)msg(e.message,true);else button.title=e.message}finally{button.disabled=false}};
 button.onclick=()=>apply(true);
 if(!preset?.serviceFrom&&(!x||(x.status==='draft'&&x.service_from===x.issue_date&&x.service_to===x.issue_date)))apply(false);
}
function editInvoice(x=null,preset=null){editing=x;const progressBilling=preset?.progressBilling||x?.progressBilling||null;const history=(selectedRun.invoices||[]).filter(i=>['TR','SR','RE'].includes(i.kind)&&i.status==='issued'&&i.id!==x?.id),nextTr=history.filter(i=>i.kind==='TR').length+1,titleFor=k=>k==='TR'?`${nextTr}. Teilrechnung`:k==='SR'?'Schlussrechnung':'Rechnung',priorNet=history.reduce((s,i)=>s+Number(i.increment_net||0),0),priorVat=history.reduce((s,i)=>s+Number(i.increment_vat||0),0),priorGross=history.reduce((s,i)=>s+Number(i.increment_gross||0),0),paidGross=Number(selectedRun.paidGross||0),due=new Date((x?.issue_date||today())+'T12:00:00');due.setDate(due.getDate()+Number(settings.default_due_days||14));const lines=preset?.lines|| (x?.lines?.length?x.lines:[{description:'Kumulativer Leistungsstand lt. Auftrag',quantity:1,unit:'PA',unit_price:priorNet,discount_percent:0}]),historyRows=history.map((i,n)=>`${esc(i.invoice_number||'')}${i.kind==='TR'?' · '+(n+1)+'. Teilrechnung':' · '+esc(i.kind)} · netto ${money(i.increment_net)} · brutto ${money(i.increment_gross)}`).join('<br>');$('editor').innerHTML=`<div class="card section"><div class="head"><h2 id="editorTitle">${x?'Entwurf bearbeiten':'Neue '+titleFor('TR')}</h2><button id="editorClose">×</button></div><div class="grid3"><label>Art<select id="invKind"><option value="TR">Teilrechnung</option><option value="SR">Schlussrechnung</option><option value="RE">Rechnung</option></select></label>${dateControl('invDate','Rechnungsdatum',x?.issue_date||today())}${dateControl('dueDate','Fällig am',x?.due_date||due.toISOString().slice(0,10))}${dateControl('serviceFrom','Leistung von',x?.service_from||today())}${dateControl('serviceTo','Leistung bis',x?.service_to||today())}<label>USt-Art<select id="taxMode"><option value="AT20">20 % Österreich</option><option value="CHLI81">8,1 % Schweiz / Liechtenstein</option><option value="RC19">0 % · § 19 Übergang Steuerschuld</option><option value="EU0">0 % · EU-Auslandslieferung</option></select></label><label id="recipientUidLabel">Kunden-UID<input id="recipientUid" value="${esc(x?.recipient_uid||selectedRun.customer_uid||'')}"></label><label>Deckungsrücklass %<input id="retention" inputmode="decimal" value="${x?.retention_percent||0}"></label><label>Rabatt %<input id="discount" inputmode="decimal" value="${x?.discount_percent||0}"></label><label>Skonto %<input id="cashDiscount" inputmode="decimal" value="${x?.cash_discount_percent||0}"></label>${dateControl('cashUntil','Skonto bis',x?.cash_discount_until||'')}<label>Betreff<input id="subject" value="${esc(x?.subject||selectedRun.label)}"></label></div>${history.length?`<div class="section"><h3>Bisheriger Stand aus WW / KRISTINE</h3><div class="summary"><div>Abgerechnet netto<strong>${money(priorNet)}</strong></div><div>USt<strong>${money(priorVat)}</strong></div><div>Abgerechnet brutto<strong>${money(priorGross)}</strong></div><div>Erhaltene Zahlungen<strong>${money(paidGross)}</strong></div></div><div class="small muted">${historyRows}</div><div class="small" style="margin-top:9px;color:var(--amber)">Unten steht bereits der bisherige Netto-Leistungsstand. Für die ${nextTr}. Teilrechnung bitte auf den neuen kumulierten Gesamtstand erhöhen – nicht nur den Zusatzbetrag eingeben.</div></div>`:''}<div class="section"><h3>Leistungen / kumulierter Stand</h3><table class="lines"><thead><tr><th>Pos</th><th>Leistung</th><th>Menge</th><th>Einheit</th><th>Gesamtstand netto</th><th>Rabatt %</th><th></th></tr></thead><tbody id="lineRows"></tbody></table><button id="addLine">+ Position</button></div><label class="section">Zusatztext<textarea id="notes">${esc(x?.notes||'')}</textarea></label><div class="row section"><button id="saveDraft" class="primary">Entwurf speichern</button><button id="savePreview">Speichern & PDF prüfen</button>${canDeleteDraft(x)?`<button id="deleteDraft" class="danger">Entwurf löschen</button>`:''}</div></div>`;setupServicePeriod(x,preset);$('invKind').value=preset?.kind||x?.kind||'TR';$('invKind').disabled=!!progressBilling;$('invKind').onchange=()=>{if(!x)$('editorTitle').textContent='Neue '+titleFor($('invKind').value)};$('taxMode').value=x?.tax_mode||'AT20';let model=lines.map(l=>({description:l.description||'',quantity:l.quantity??1,unit:l.unit||'PA',unitPrice:l.unit_price??l.unitPrice??0,discountPercent:l.discount_percent??l.discountPercent??0,billingComponent:l.billingComponent||l.billing_component||''}));function renderLines(){$('lineRows').innerHTML=model.map((l,i)=>`<tr><td>${i+1}</td><td><input class="desc" data-f="description" data-i="${i}" value="${esc(l.description)}">${true?`<select data-f="billingComponent" data-i="${i}">${[["fixed","Fixauftrag"],["regie","Regie"],["prior","Bisheriger Stand"]].map(([v,t])=>`<option value="${v}" ${(l.billingComponent||"fixed")===v?"selected":""}>${t}</option>`).join("")}</select>`:""}</td><td><input data-f="quantity" data-i="${i}" value="${esc(l.quantity)}"></td><td><input data-f="unit" data-i="${i}" value="${esc(l.unit)}"></td><td><input data-f="unitPrice" data-i="${i}" value="${esc(l.unitPrice)}"></td><td><input data-f="discountPercent" data-i="${i}" value="${esc(l.discountPercent)}" placeholder="${l.unit==='SUMME'?'Materialrabatt':''}"></td><td><button data-del="${i}">×</button></td></tr>`).join('');$('lineRows').querySelectorAll('input,select').forEach(e=>{e.oninput=()=>{const i=Number(e.dataset.i),f=e.dataset.f;model[i][f]=e.value;if(f==='discountPercent'&&model[i].unit==='SUMME'){for(let j=i-1;j>=0;j--){const unit=String(model[j].unit||'').toUpperCase();if(unit==='MATERIAL')break;if(['TAG','ARBEIT'].includes(unit))break;model[j].discountPercent=e.value}}};e.onchange=()=>{if(e.dataset.f==='discountPercent'&&model[Number(e.dataset.i)].unit==='SUMME')renderLines()}});$('lineRows').querySelectorAll('[data-del]').forEach(e=>e.onclick=()=>{model.splice(Number(e.dataset.del),1);renderLines()})}renderLines();if(progressBilling){const note=document.createElement('details');note.innerHTML='<summary>Geprüfter Rechenweg / Korrektur</summary><pre style=\"white-space:pre-wrap\"></pre>';note.querySelector('pre').textContent=progressBilling.kind+' · '+progressBilling.completionPercent+' % Fixauftrag\nFixauftrag jetzt: '+money(progressBilling.fixedToInvoice)+'\nRegie jetzt: '+money(progressBilling.regieToInvoice)+'\nGesamt netto: '+money(progressBilling.amountToInvoice)+'\nNotiz: '+(progressBilling.reason||'keine')+'\nGeprüft: '+progressBilling.reviewedAt;$('editorTitle').parentElement.after(note);$('editorTitle').textContent='Neue '+titleFor($('invKind').value)}$('addLine').onclick=()=>{model.push({description:'',quantity:1,unit:'PA',unitPrice:0,discountPercent:0});renderLines()};if($('deleteDraft'))$('deleteDraft').onclick=()=>deleteInvoiceDraft(editing.id);$('editorClose').onclick=()=>{$('editor').innerHTML=''};document.querySelectorAll('[data-date-minus]').forEach(b=>b.onclick=()=>shiftDate(b.dataset.dateMinus,-1));document.querySelectorAll('[data-date-plus]').forEach(b=>b.onclick=()=>shiftDate(b.dataset.datePlus,1));async function save(preview){const payload={runId:selectedRun.id,kind:$('invKind').value,issueDate:$('invDate').value,dueDate:$('dueDate').value,serviceFrom:$('serviceFrom').value,serviceTo:$('serviceTo').value,taxMode:$('taxMode').value,recipientUid:$('recipientUid').value,retentionPercent:$('retention').value,discountPercent:$('discount').value,cashDiscountPercent:$('cashDiscount').value,cashDiscountUntil:$('cashUntil').value,subject:$('subject').value,notes:$('notes').value,lines:model,progressBilling};const d=await api(editing?'/api/outgoing/invoices/'+editing.id:'/api/outgoing/invoices',{method:editing?'PUT':'POST',body:JSON.stringify(payload)});editing=d.invoice;if(canDeleteDraft(editing)&&!$('deleteDraft')){$('savePreview').insertAdjacentHTML('afterend','<button id="deleteDraft" class="danger">Entwurf löschen</button>');$('deleteDraft').onclick=()=>deleteInvoiceDraft(editing.id)}msg('Entwurf gespeichert.');await loadRun(selectedRun.id);if(preview)window.open('/api/outgoing/invoices/'+editing.id+'/preview.pdf','_blank')} $('saveDraft').onclick=()=>save(false).catch(e=>msg(e.message,true));$('savePreview').onclick=()=>save(true).catch(e=>msg(e.message,true))}
const editInvoiceBase=editInvoice;editInvoice=function(x=null,preset=null){editInvoiceBase(x,preset);const head=$('editorTitle')?.parentElement;if(!head||$('invoiceRecipientBlock'))return;head.insertAdjacentHTML('afterend',invoiceRecipientBlock(selectedRun));$('editorEditRecipient').onclick=showRecipient;const field=$('subject'),label=field?.closest('label');if(label){label.classList.add('invoice-subject');label.style.cssText='display:grid;gap:7px;margin:14px 0;padding:14px;border:1px solid #385c46;border-radius:11px;background:#101a15';label.firstChild.textContent='Rechnungstext unter der Adresse / Schadensnummer';field.style.width='100%';field.setAttribute('aria-label','Rechnungstext / Schadensnummer');const hint=document.createElement('span');hint.className='small muted';hint.textContent='Diese Zeile wird auf der PDF gedruckt. Hier ergänzen, dann Entwurf speichern oder Speichern & PDF prüfen. Änderungen in den Stammdaten werden nicht automatisch übernommen.';label.appendChild(hint);$('invoiceRecipientBlock').after(label)}};
function decimalInput(value){const text=String(value??'').trim().replace(/\s/g,'');if(!text)return 0;const normalized=text.includes(',')&&text.includes('.')?text.replace(/\./g,'').replace(',','.'):text.replace(',','.');const number=Number(normalized);return Number.isFinite(number)?number:0}
function editorLineTotal(row){const inputs=[...row.querySelectorAll('input')],value=f=>decimalInput(inputs.find(x=>x.dataset.f===f)?.value);return value('quantity')*value('unitPrice')*(1-value('discountPercent')/100)}
function updateEditorPositionTotal(row){const cell=row.querySelector('.pos-total-cell');if(cell)cell.textContent=money(editorLineTotal(row))}
function roundEditorMoney(value){return Math.round((Number(value||0)+Number.EPSILON)*100)/100}
function updateInvoiceLiveTotals(){const box=$('invoiceLiveTotals');if(!box)return;const lineSubtotal=[...($('lineRows')?.rows||[])].reduce((sum,row)=>sum+roundEditorMoney(editorLineTotal(row)),0),percent=id=>Math.max(0,Math.min(100,decimalInput($(id)?.value))),retention=roundEditorMoney(lineSubtotal*percent('retention')/100),afterRetention=roundEditorMoney(lineSubtotal-retention),invoiceDiscount=roundEditorMoney(afterRetention*percent('discount')/100),cumulativeNet=roundEditorMoney(afterRetention-invoiceDiscount),vatRate=({AT20:20,CHLI81:8.1,RC19:0,EU0:0})[$('taxMode')?.value]||0,cumulativeVat=roundEditorMoney(cumulativeNet*vatRate/100),cumulativeGross=roundEditorMoney(cumulativeNet+cumulativeVat),previous=(selectedRun?.invoices||[]).filter(row=>row.status==='issued'&&['TR','SR','RE'].includes(row.kind)&&row.id!==editing?.id),priorNet=roundEditorMoney(previous.reduce((sum,row)=>sum+Number(row.increment_net||0),0)),priorVat=roundEditorMoney(previous.reduce((sum,row)=>sum+Number(row.increment_vat||0),0)),priorGross=roundEditorMoney(previous.reduce((sum,row)=>sum+Number(row.increment_gross||0),0)),net=roundEditorMoney(cumulativeNet-priorNet),vat=roundEditorMoney(cumulativeVat-priorVat),gross=roundEditorMoney(cumulativeGross-priorGross),hasPrior=Math.abs(priorGross)>0;box.querySelector('[data-live-net-label]').textContent=hasPrior?'Netto dieser Rechnung':'Netto';box.querySelector('[data-live-net]').textContent=money(net);box.querySelector('[data-live-vat-label]').textContent=`MwSt ${new Intl.NumberFormat('de-AT',{maximumFractionDigits:1}).format(vatRate)} %`;box.querySelector('[data-live-vat]').textContent=money(vat);box.querySelector('[data-live-gross-label]').textContent=hasPrior?'Brutto dieser Rechnung':'Brutto';box.querySelector('[data-live-gross]').textContent=money(gross);const hint=$('recipientUidHint'),required=$('taxMode')?.value==='AT20'&&Boolean(String(selectedRun?.customer_company||'').trim())&&Math.abs(gross)>10000;if(hint){hint.classList.toggle('required',required&&!String($('recipientUid')?.value||'').trim());hint.textContent=required?(String($('recipientUid')?.value||'').trim()?'UID für diese Firmenrechnung vorhanden.':'Über 10.000 € brutto: Kunden-UID ist für diese Firmenrechnung Pflicht.'):'Bei Firmenrechnungen über 10.000 € brutto erforderlich.'}}
function mountInvoiceUidTools(){const label=$('recipientUidLabel'),input=$('recipientUid');if(!label||!input)return;label.classList.remove('hide');if(!label.querySelector('.uid-tools')){const tools=document.createElement('div');tools.className='uid-tools';input.before(tools);tools.append(input);const search=document.createElement('button');search.type='button';search.textContent='Aus WW suchen';search.onclick=()=>findCustomerUid('recipientUid').catch(e=>msg(e.message,true));const verify=document.createElement('button');verify.type='button';verify.textContent='Prüfen';verify.onclick=openVies;tools.append(search,verify);const hint=document.createElement('small');hint.id='recipientUidHint';hint.className='uid-hint muted';label.append(hint)}const tax=$('taxMode');if(tax)tax.onchange=()=>{label.classList.remove('hide');updateInvoiceLiveTotals()};if(!input.value&&!input.dataset.uidLookupTried){input.dataset.uidLookupTried='1';findCustomerUid('recipientUid',true).catch(()=>{})}if(!input.dataset.uidTotalsWired){input.dataset.uidTotalsWired='1';input.addEventListener('input',updateInvoiceLiveTotals)}updateInvoiceLiveTotals()}
function mountInvoiceLiveTotals(){const add=$('addLine');if(!add)return;let footer=add.closest('.line-footer'),box=$('invoiceLiveTotals');if(!footer){footer=document.createElement('div');footer.className='line-footer';add.before(footer);footer.append(add)}if(!box){box=document.createElement('div');box.id='invoiceLiveTotals';box.className='invoice-live-totals';box.innerHTML='<div><span data-live-net-label>Netto</span><strong data-live-net>€ 0,00</strong></div><div><span data-live-vat-label>MwSt</span><strong data-live-vat>€ 0,00</strong></div><div class="gross"><span data-live-gross-label>Brutto</span><strong data-live-gross>€ 0,00</strong></div>';footer.append(box)}for(const id of ['retention','discount','taxMode']){const field=$(id);if(field&&!field.dataset.liveTotalsWired){field.dataset.liveTotalsWired='1';field.addEventListener('input',updateInvoiceLiveTotals);field.addEventListener('change',updateInvoiceLiveTotals)}}updateInvoiceLiveTotals()}
function decorateRegieEditor(){const body=$('lineRows');if(!body)return;const head=body.closest('table')?.querySelector('thead tr');if(head&&!head.querySelector('.pos-total-head')){const th=document.createElement('th');th.className='pos-total-head';th.textContent='Positionssumme';head.insertBefore(th,head.lastElementChild)}let report=0,inMaterial=false,reportTotal=0,beforeReports=[...body.rows].some(row=>[...row.querySelectorAll('input')].some(input=>input.dataset.f==='unit'&&String(input.value||'').toUpperCase()==='TAG'));for(const row of [...body.rows]){if(!row.querySelector('.pos-total-cell')){const td=document.createElement('td');td.className='pos-total-cell';row.insertBefore(td,row.lastElementChild)}const cells=[...row.cells],inputs=[...row.querySelectorAll('input')],desc=inputs.find(x=>x.dataset.f==='description'),unitInput=inputs.find(x=>x.dataset.f==='unit'),unit=String(unitInput?.value||'').toUpperCase();row.classList.remove('regie-report-head','regie-section-head','regie-report-sum','regie-material-start');cells.forEach(cell=>cell.classList.remove('regie-hidden'));if(cells[1])cells[1].colSpan=1;if(unit==='TAG'){beforeReports=false;report++;reportTotal=0;inMaterial=false;row.classList.add('regie-report-head');const date=(desc?.value||'').match(/\d{1,2}\.\d{1,2}\.\d{4}/)?.[0]||'';if(desc&&date&&!/^\d+\. Bericht/.test(desc.value)){desc.value=`${report}. Bericht - ${date}`;desc.dispatchEvent(new Event('input',{bubbles:true}))}if(cells[0])cells[0].textContent=String(report);if(cells[1])cells[1].colSpan=6;[2,3,4,5,6].forEach(i=>cells[i]?.classList.add('regie-hidden'));continue}if(unit==='BAUTEIL'){row.classList.add('regie-section-head');if(cells[0])cells[0].textContent='';if(cells[1])cells[1].colSpan=6;[2,3,4,5,6].forEach(i=>cells[i]?.classList.add('regie-hidden'));continue}if(unit==='ARBEIT'||unit==='MATERIAL'){if(unit==='MATERIAL')inMaterial=true;if(desc&&unit==='ARBEIT'&&desc.value!=='Arbeit'){desc.value='Arbeit';desc.dispatchEvent(new Event('input',{bubbles:true}))}row.classList.add('regie-section-head');if(cells[0])cells[0].textContent='';if(cells[1])cells[1].colSpan=6;[2,3,4,5,6].forEach(i=>cells[i]?.classList.add('regie-hidden'));continue}if(unit==='SUMME'){row.classList.add('regie-report-sum');if(desc&&desc.value!==`Summe ${report}`){desc.value=`Summe ${report}`;desc.dispatchEvent(new Event('input',{bubbles:true}))}if(cells[0])cells[0].textContent='';if(cells[1])cells[1].colSpan=4;[2,3,4].forEach(i=>cells[i]?.classList.add('regie-hidden'));if(cells[6])cells[6].textContent=money(reportTotal);continue}updateEditorPositionTotal(row);if(beforeReports){if(!row.dataset.totalWired){row.dataset.totalWired='1';row.addEventListener('input',()=>updateEditorPositionTotal(row))}continue}const labor=['STD','STD.','H','H.'].includes(unit);if(!labor&&!inMaterial){row.classList.add('regie-material-start');inMaterial=true}reportTotal+=editorLineTotal(row);if(!row.dataset.totalWired){row.dataset.totalWired='1';row.addEventListener('input',()=>updateEditorPositionTotal(row))}}}
function addEditorInsertButtons(){if(!editing||editing.status!=='draft')return;const rows=[...($('lineRows')?.rows||[])];let beforeReports=rows.some(row=>[...row.querySelectorAll('input')].some(input=>input.dataset.f==='unit'&&String(input.value||'').toUpperCase()==='TAG'));for(const row of rows){const unit=[...row.querySelectorAll('input')].find(x=>x.dataset.f==='unit'),desc=[...row.querySelectorAll('input')].find(x=>x.dataset.f==='description'),marker=String(unit?.value||'').toUpperCase();if(marker==='TAG')beforeReports=false;if(!desc||beforeReports)continue;if(marker==='SUMME'&&!row.querySelector('.insert-material-here')){const button=document.createElement('button');button.type='button';button.className='good insert-material-here';button.style.margin='6px 0 0 8px';button.textContent='+ Material hier';button.onclick=()=>insertMaterialAtSummary(editing.id,Number(desc.dataset.i)).catch(e=>msg(e.message,true));desc.parentElement.append(button)}else if(!['TAG','BAUTEIL','ARBEIT','MATERIAL','SUMME'].includes(marker)&&!row.querySelector('.insert-material-after')){const button=document.createElement('button');button.type='button';button.className='ghost insert-material-after';button.textContent='+ Material danach';button.onclick=()=>insertMaterialAtSummary(editing.id,Number(desc.dataset.i)+1).catch(e=>msg(e.message,true));desc.parentElement.append(button)}}}
function addReportDiscountControls(){let reportRows=[];for(const row of [...($('lineRows')?.rows||[])]){const inputs=[...row.querySelectorAll('input')],unit=String(inputs.find(x=>x.dataset.f==='unit')?.value||'').toUpperCase();if(unit==='TAG'){reportRows=[];continue}if(unit!=='SUMME'){reportRows.push(row);continue}const materialDiscount=inputs.find(x=>x.dataset.f==='discountPercent');materialDiscount?.parentElement?.classList.add('report-material-discount');const laborRows=reportRows.filter(item=>{const value=[...item.querySelectorAll('input')].find(x=>x.dataset.f==='unit')?.value||'';return ['STD','STD.','H','H.'].includes(String(value).toUpperCase())}),discounts=laborRows.map(item=>[...item.querySelectorAll('input')].find(x=>x.dataset.f==='discountPercent')).filter(Boolean),values=[...new Set(discounts.map(input=>String(input.value||'0')))];let label=row.querySelector('.work-discount-control'),field=label?.querySelector('input');if(label&&field){if(document.activeElement!==field)field.value=values.length===1?values[0]:'';continue}label=document.createElement('label');label.className='work-discount-control';const caption=document.createElement('span');caption.textContent='Rabatt Arbeit %';field=document.createElement('input');field.type='number';field.min='0';field.max='100';field.step='0.1';field.value=values.length===1?values[0]:'';field.placeholder='0';field.addEventListener('input',()=>{for(const input of discounts){input.value=field.value;input.dispatchEvent(new Event('input',{bubbles:true}))}decorateRegieEditor();updateInvoiceLiveTotals()});label.append(caption,field);row.cells[1]?.append(label)}}
let lineCatalog=null,lineCatalogPromise=null,lineCatalogProject='';
function ensureLineCatalog(){const project=[selectedRun?.id,selectedRun?.billing_rate,selectedRun?.material_markup_percent].join(':');if(lineCatalog&&lineCatalogProject===project)return Promise.resolve(lineCatalog);if(lineCatalogProject!==project){lineCatalog=null;lineCatalogPromise=null;lineCatalogProject=project}if(!lineCatalogPromise)lineCatalogPromise=api('/api/outgoing/line-catalog?run='+encodeURIComponent(selectedRun?.id||'')+'&project='+encodeURIComponent(selectedRun?.project_number||'')).then(d=>lineCatalog={employees:d.employees||[],materials:d.materials||[],orderPositions:d.orderPositions||[],orderNumber:d.orderNumber||'',materialMarkup:Number(d.materialMarkup||80),billingRate:Number(d.billingRate||75)}).catch(e=>{console.warn('Auswahllisten konnten nicht geladen werden',e);return lineCatalog={employees:[],materials:[],orderPositions:[],orderNumber:'',materialMarkup:80,billingRate:75}});return lineCatalogPromise}
function editorRowsAsLines(){return [...($('lineRows')?.rows||[])].map(row=>{const inputs=[...row.querySelectorAll('input')],value=field=>inputs.find(x=>x.dataset.f===field)?.value??'';return {description:value('description'),quantity:value('quantity'),unit:value('unit'),unitPrice:value('unitPrice'),discountPercent:value('discountPercent'),billingComponent:row.querySelector('[data-f="billingComponent"]')?.value||'fixed'}})}
function appendEditorLine(line){$('addLine')?.click();const row=$('lineRows')?.rows?.[$('lineRows').rows.length-1];if(!row)return;for(const [field,value] of Object.entries(line)){const input=row.querySelector(`[data-f="${field}"]`);if(input){input.value=value??'';input.dispatchEvent(new Event('input',{bubbles:true}))}}}
function mountOrderPositionPicker(){const section=$('lineRows')?.closest('.section');if(!section||section.querySelector('#orderPositionPicker')||!selectedRun?.project_number)return;const picker=document.createElement('details');picker.id='orderPositionPicker';picker.className='order-picker';picker.open=true;picker.innerHTML='<summary>Auftragspositionen auswählen</summary><div class="small muted" style="margin-top:8px">Auftragspositionen werden geladen …</div>';section.insertBefore(picker,section.querySelector('table'));ensureLineCatalog().then(catalog=>{const positions=catalog.orderPositions||[];if(!positions.length){picker.innerHTML='<summary>Auftragspositionen</summary><div class="small muted" style="margin-top:8px">Für diese Baustelle sind noch keine Auftragspositionen aus WinWorker oder KRISTINE verfügbar.</div>';picker.open=false;return}const rows=positions.map((p,i)=>`<tr><td><input type="checkbox" data-order-position="${i}"></td><td>${esc(p.number||i+1)}</td><td>${p.groupName?`<span class="small muted">${esc(p.groupName)}</span><br>`:''}${esc(p.description)}</td><td>${esc(p.quantity)}</td><td>${esc(p.unit)}</td><td class="money">${money(p.unitPrice)}</td><td class="money">${money(Number(p.quantity||0)*Number(p.unitPrice||0)*(1-Number(p.discountPercent||0)/100))}</td></tr>`).join('');picker.innerHTML=`<summary>Auftragspositionen${catalog.orderNumber?' · '+esc(catalog.orderNumber):''} (${positions.length})</summary><div class="small muted" style="margin:8px 0">Nur angehakte Positionen werden oberhalb der Regie übernommen. Danach sind sie normal änderbar oder mit × löschbar.</div><table class="order-picker-table"><thead><tr><th>✓</th><th>Pos.</th><th>Leistung</th><th>Menge</th><th>Einheit</th><th class="money">EP netto</th><th class="money">Summe</th></tr></thead><tbody>${rows}</tbody></table><div class="row"><button type="button" id="orderSelectAll">Alle</button><button type="button" id="orderSelectNone">Keine</button><button type="button" class="good" id="orderAddSelected">Ausgewählte oberhalb der Regie übernehmen</button></div>`;const checks=()=>[...picker.querySelectorAll('[data-order-position]')];picker.querySelector('#orderSelectAll').onclick=()=>checks().forEach(x=>x.checked=true);picker.querySelector('#orderSelectNone').onclick=()=>checks().forEach(x=>x.checked=false);picker.querySelector('#orderAddSelected').onclick=()=>{const selected=checks().filter(x=>x.checked&&!x.disabled);if(!selected.length){msg('Bitte mindestens eine Auftragsposition anhaken.',true);return}const existing=editorRowsAsLines();while($('lineRows')?.rows?.length)$('lineRows').rows[$('lineRows').rows.length-1].querySelector('[data-del]')?.click();for(const checkbox of selected){const p=positions[Number(checkbox.dataset.orderPosition)];appendEditorLine({description:p.description,quantity:p.quantity,unit:p.unit,unitPrice:p.unitPrice,discountPercent:p.discountPercent||0});checkbox.disabled=true;checkbox.checked=false}for(const line of existing){if(existing.length===1&&line.description==='Kumulativer Leistungsstand lt. Auftrag'&&!Number(line.unitPrice||0))continue;appendEditorLine(line)}decorateRegieEditor();mountInvoiceLiveTotals();updateInvoiceLiveTotals();msg(`${selected.length} Auftragsposition(en) oberhalb der Regie übernommen.`)}}).catch(error=>{picker.innerHTML=`<summary>Auftragspositionen</summary><div class="small muted" style="margin-top:8px">Nicht verfügbar: ${esc(error.message)}</div>`})}
function catalogDatalist(id,items){let list=$(id);if(!list){list=document.createElement('datalist');list.id=id;document.body.append(list)}const choices=items.flatMap(item=>[item.name,...(item.aliases||[])].map(name=>({name,item})));list.replaceChildren(...choices.map(choice=>{const item=choice.item,option=document.createElement('option');option.value=choice.name;option.label=[item.unit,item.unitPrice?money(item.unitPrice):''].filter(Boolean).join(' · ');return option}));return list}
function applyCatalogChoice(row,items){const inputs=[...row.querySelectorAll('input')],desc=inputs.find(x=>x.dataset.f==='description'),unit=inputs.find(x=>x.dataset.f==='unit'),price=inputs.find(x=>x.dataset.f==='unitPrice'),value=desc?.value||'';const choice=items.find(item=>[item.name,...(item.aliases||[])].some(name=>name.localeCompare(value,'de',{sensitivity:'base'})===0));if(!choice)return;if(desc&&desc.value!==choice.name){desc.value=choice.name;desc.dispatchEvent(new Event('input',{bubbles:true}))}if(unit&&choice.unit){unit.value=choice.unit;unit.dispatchEvent(new Event('input',{bubbles:true}))}if(price&&Number(choice.unitPrice)>0){price.value=Number(choice.unitPrice).toFixed(2);price.dispatchEvent(new Event('input',{bubbles:true}))}decorateRegieEditor()}
function wireEditorCatalogs(){if(!selectedRun||(editing&&editing.status!=='draft'))return;ensureLineCatalog().then(catalog=>{catalogDatalist('outgoingEmployeeChoices',catalog.employees);catalogDatalist('outgoingMaterialChoices',catalog.materials);const rows=[...($('lineRows')?.rows||[])];let inMaterial=false,beforeReports=rows.some(row=>[...row.querySelectorAll('input')].some(input=>input.dataset.f==='unit'&&String(input.value||'').toUpperCase()==='TAG'));for(const row of rows){const inputs=[...row.querySelectorAll('input')],desc=inputs.find(x=>x.dataset.f==='description'),unit=String(inputs.find(x=>x.dataset.f==='unit')?.value||'').trim().toUpperCase(),price=inputs.find(x=>x.dataset.f==='unitPrice');if(unit==='TAG'){beforeReports=false;inMaterial=false;continue}if(beforeReports)continue;if(unit==='MATERIAL'){inMaterial=true;continue}if(['BAUTEIL','ARBEIT','SUMME'].includes(unit)){if(unit==='SUMME')inMaterial=false;continue}const labor=['STD','STD.','H','H.'].includes(unit);if(!labor&&!inMaterial)inMaterial=true;const items=labor?catalog.employees:(inMaterial?catalog.materials:[]),listId=labor?'outgoingEmployeeChoices':(inMaterial?'outgoingMaterialChoices':'');if(!desc||!listId)continue;desc.setAttribute('list',listId);desc.setAttribute('autocomplete','off');if(inMaterial&&!selectedRun.project_number&&!desc.placeholder)desc.placeholder='Material suchen …';if(!desc.dataset.catalogWired){desc.dataset.catalogWired='1';desc.addEventListener('change',()=>applyCatalogChoice(row,items))}if(labor||(inMaterial&&Number(price?.value||0)<=0))applyCatalogChoice(row,items)}})}
function mountPricingFactbox(){const grid=$('editor')?.querySelector('.grid3');if(!grid||grid.querySelector('.pricing-factbox'))return;const locked=Boolean(selectedRun?.pricing_locked_at),box=document.createElement('div');box.className='pricing-factbox'+(locked?' locked':'');box.innerHTML=`<label>Regiestundensatz netto<input id="runBillingRate" type="number" min="0.01" step="0.01" value="${Number(selectedRun?.billing_rate||75).toFixed(2)}" ${locked?'disabled':''}></label><label>Materialaufschlag %<input id="runMaterialMarkup" type="number" min="0" step="0.1" value="${Number(selectedRun?.material_markup_percent||80)}" ${locked?'disabled':''}></label><div class="pricing-rule"><strong>Preisbasis</strong><br>Little Greene: VK brutto ÷ 1,20 · übriges Material: EK + Aufschlag</div>${locked?'<span class="pill closed">Seit der 1. Rechnung fixiert</span>':'<button id="saveRunPricing" type="button" class="good">Preisbasis speichern</button>'}`;grid.append(box);if(locked)return;$('saveRunPricing').onclick=async()=>{try{const rate=Number($('runBillingRate').value||0),markup=Number($('runMaterialMarkup').value||0),d=await api('/api/outgoing/runs/'+selectedRun.id+'/pricing',{method:'PUT',body:JSON.stringify({billingRate:rate,materialMarkupPercent:markup})});Object.assign(selectedRun,d.run);lineCatalog=null;lineCatalogPromise=null;lineCatalogProject='';for(const row of [...($('lineRows')?.rows||[])]){const inputs=[...row.querySelectorAll('input')],unit=String(inputs.find(x=>x.dataset.f==='unit')?.value||'').toUpperCase(),price=inputs.find(x=>x.dataset.f==='unitPrice');if(price&&['STD','STD.','H','H.'].includes(unit)){price.value=rate.toFixed(2);price.dispatchEvent(new Event('input',{bubbles:true}))}}decorateRegieEditor();wireEditorCatalogs();msg('Preisbasis für diesen Rechnungslauf gespeichert.')}catch(e){msg(e.message,true)}}}
function mountInvoiceContext(){
 const section=$('lineRows')?.closest('.section');
 if(!section||section.querySelector('#invoiceContext')||!selectedRun?.project_number)return;
 const runId=selectedRun.id,box=document.createElement('div');box.id='invoiceContext';box.className='order-picker';box.style.marginBottom='14px';
 box.innerHTML='<strong>Auftrag ohne Regie · nur intern</strong><p class="small muted">Auftragswert und Regieberichte werden geladen …</p>';
 section.insertBefore(box,section.firstChild);
 api('/api/outgoing/invoice-context?run='+encodeURIComponent(runId)).then(data=>{
  if(selectedRun?.id!==runId||!box.isConnected)return;
  const reports=window.KristaRegieBilling.dedupeReports(data.reports||[]).filter(r=>r.documentType!=='delivery_note'&&!r.pricePending&&r.billingReady!==false&&String(r.status||'').toLowerCase()!=='draft');
  let chosen=reports;
  const value=r=>({labor:decimalInput(r.laborCost??(r.employeeDetails||[]).reduce((s,e)=>s+decimalInput(e.cost),0)),material:decimalInput(r.materialCost??r.materialTotal??(r.materials||[]).reduce((s,m)=>s+decimalInput(m.cost),0))});
  const sums=()=>chosen.reduce((s,r)=>{const v=value(r);s.labor+=v.labor;s.material+=v.material;return s},{labor:0,material:0});
  box.innerHTML='<div class="summary"><div>Auftrag ohne Regie · nur intern<strong>'+ (data.fixedOrderNet===null||data.fixedOrderNet===undefined?'Nicht verfügbar':money(data.fixedOrderNet))+'</strong></div><div>Berichte · Gesamtstand<strong data-context-count></strong></div><div>Arbeit netto<strong data-context-labor></strong></div><div>Material netto vor Rabatt<strong data-context-material></strong></div></div><p class="small muted">Auftragswert wird nicht auf die Kundenrechnung gedruckt. Regie umfasst auch bereits abgerechnete Berichte; bisherige Teilrechnungen werden vom Gesamtstand abgezogen.</p><details><summary>Berichte auswählen</summary><div data-context-reports></div></details><button type="button" class="good" data-context-use>Regie aus Berichten übernehmen</button>';
  const draw=()=>{const total=sums(),range=window.KristaRegieBilling.reportRange(chosen);box.querySelector('[data-context-count]').textContent=chosen.length+(range?' · '+range:'');box.querySelector('[data-context-labor]').textContent=money(total.labor);box.querySelector('[data-context-material]').textContent=money(total.material);box.querySelector('[data-context-use]').disabled=!chosen.length};
  box.querySelector('[data-context-reports]').innerHTML=reports.map((r,i)=>'<label style="display:flex;gap:8px;align-items:center"><input style="width:auto;min-height:0" type="checkbox" checked data-context-report="'+i+'"> '+esc(r.reportNumber||r.name||r.reportDate||('Bericht '+(i+1)))+' · '+esc(r.reportDate||'')+'</label>').join('');
  box.querySelectorAll('[data-context-report]').forEach(c=>c.onchange=()=>{chosen=[...box.querySelectorAll('[data-context-report]:checked')].map(x=>reports[Number(x.dataset.contextReport)]);draw()});
  box.querySelector('[data-context-use]').onclick=()=>{
   const existing=editorRowsAsLines(),isRegie=l=>l.billingComponent==='regie'||/^(regiearbeit|regieleistung|arbeit|material).*\b(bericht|rapport)/i.test(l.description);
   if(existing.some(l=>['TAG','ARBEIT','MATERIAL','SUMME','BAUTEIL'].includes(String(l.unit).toUpperCase()))){msg('Dieser Entwurf enthält Einzelberichte. Bitte die Zusammenfassung in einem TR-Entwurf ohne Einzeltage verwenden.',true);return}
   if(existing.some(l=>l.billingComponent==='prior')){msg('Dieser Vorschlag enthält einen zusammengefassten bisherigen Stand. Bitte zuerst den kumulierten Fixauftragsstand getrennt von Regie prüfen.',true);return}
   const previous=existing.filter(isRegie),keep=existing.filter(l=>!isRegie(l));
   if(previous.length&&!confirm('Vorhandene Regiepositionen durch den gewählten gesamten Berichtsstand ersetzen?'))return;
   const total=sums(),range=window.KristaRegieBilling.reportRange(chosen),suffix=' · '+chosen.length+' Berichte'+(range?' '+range:'');
   const oldDiscount=material=>decimalInput(previous.find(l=>material?/^material/i.test(l.description):!/^material/i.test(l.description))?.discountPercent||0);
   const additions=[{description:'Regiearbeit lt. Berichten'+suffix,quantity:1,unit:'PA',unitPrice:roundEditorMoney(total.labor),discountPercent:oldDiscount(false),billingComponent:'regie'},{description:'Material lt. Berichten'+suffix,quantity:1,unit:'PA',unitPrice:roundEditorMoney(total.material),discountPercent:oldDiscount(true),billingComponent:'regie'}];
   while($('lineRows')?.rows?.length)$('lineRows').rows[$('lineRows').rows.length-1].querySelector('[data-del]').click();
   for(const line of [...keep,...additions])appendEditorLine(line);
   enhanceRegieEditor();updateInvoiceLiveTotals();msg(chosen.length+' Berichte als Gesamtstand übernommen. Entwurf speichern und PDF prüfen.');
  };
  draw();
 }).catch(error=>{if(box.isConnected)box.innerHTML='<strong>Auftrag ohne Regie / Regieberichte</strong><p class="small muted">'+esc(error.message)+'</p><button type="button" data-context-retry>Erneut laden</button>';box.querySelector('[data-context-retry]')?.addEventListener('click',()=>{box.remove();mountInvoiceContext()})});
}

function enhanceRegieEditor(){decorateRegieEditor();addEditorInsertButtons();addReportDiscountControls();mountPricingFactbox();mountOrderPositionPicker();mountInvoiceContext();mountInvoiceLiveTotals();mountInvoiceUidTools();wireEditorCatalogs()}
const editInvoiceBaseStyled=editInvoice;editInvoice=function(x=null,preset=null){editInvoiceBaseStyled(x,preset);enhanceRegieEditor();const body=$('lineRows');if(body){body.addEventListener('input',event=>{const row=event.target.closest('tr');if(row)updateEditorPositionTotal(row);addReportDiscountControls();decorateRegieEditor();updateInvoiceLiveTotals()});new MutationObserver(()=>enhanceRegieEditor()).observe(body,{childList:true})}};
function shiftDate(id,days){const e=$(id),d=new Date((e.value||today())+'T12:00:00');d.setDate(d.getDate()+days);e.value=d.toISOString().slice(0,10)}
async function issueInvoice(id){if(!confirm('Rechnung jetzt nummerieren und abschließen?'))return;try{const d=await api('/api/outgoing/invoices/'+id+'/issue',{method:'POST',body:'{}'}),closed=d.projectClosure?.closed?' · Baustelle geschlossen':'';msg('Rechnung '+d.invoice.invoice_number+' erstellt'+closed+'.');await Promise.all([loadRun(selectedRun.id),loadNextNumber()]);window.open(d.pdfUrl,'_blank')}catch(e){msg(e.message,true)}}
function showPayment(){window.open('/konfipay','_blank');msg('Zahlung bitte bei der Bankbewegung zuordnen. Teilbeträge und Rest bleiben dort nachvollziehbar.')}
async function savePayment(){try{await api('/api/outgoing/runs/'+selectedRun.id+'/payments',{method:'POST',body:JSON.stringify({invoiceId:$('payInvoice').value?Number($('payInvoice').value):null,paymentDate:$('payDate').value,gross:$('payGross').value,net:$('payNet').value||null,vat:$('payVat').value||null,reference:$('payRef').value})});close('paymentModal');msg('Zahlung gebucht.');await loadRun(selectedRun.id)}catch(e){msg(e.message,true)}}
async function saveCorrection(){try{const d=await api('/api/outgoing/invoices/'+correctionTarget+'/corrections',{method:'POST',body:JSON.stringify({kind:$('correctionKind').value,issueDate:$('correctionDate').value,gross:$('creditGross').value,reason:$('correctionReason').value})});close('correctionModal');msg('Korrekturentwurf angelegt.');await loadRun(selectedRun.id)}catch(e){msg(e.message,true)}}
function renderPeriodSummary(s){const values=[money(s?.netRevenue),String(Number(s?.invoiceCount||0)),String(Number(s?.wwInvoiceCount||0)),String(Number(s?.kristineInvoiceCount||0))];[...$('periodSummary').querySelectorAll('strong')].forEach((el,i)=>el.textContent=values[i])}
async function loadPeriodSummary(){const p=$('periodValue').value.replace('-','');if(!/^\d{6}$/.test(p))return;const d=await api('/api/outgoing/period-summary?period='+encodeURIComponent(p));renderPeriodSummary(d.summary)}
async function showPeriods(){const d=await api('/api/outgoing/periods');$('closedPeriods').innerHTML='<strong>Abgeschlossene KRISTINE-Monate</strong><br>'+(d.periods.map(x=>esc(x.period.slice(0,4)+'-'+x.period.slice(4))+' · '+esc(x.closed_at)).join('<br>')||'Noch keiner.');open('periodModal');await loadPeriodSummary()}async function closePeriod(){const p=$('periodValue').value.replace('-','');if(!confirm('Monat '+$('periodValue').value+' mit WW + KRISTINE prüfen und für KRISTINE endgültig abschließen?'))return;try{const d=await api('/api/outgoing/periods/close',{method:'POST',body:JSON.stringify({period:p})});renderPeriodSummary(d.summary);msg(`Monat abgeschlossen · ${d.summary.invoiceCount} Belege · ${money(d.summary.netRevenue)} netto.`);await showPeriods()}catch(e){msg(e.message,true)}}
$('newStandaloneInvoice').onclick=showNewInvoiceChoice;$('newProjectInvoice').onclick=chooseProjectInvoice;$('newSaleInvoice').onclick=showSaleInvoice;$('saleSearchButton').onclick=()=>searchSaleCustomer().catch(e=>msg(e.message,true));$('saleSearch').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();searchSaleCustomer().catch(x=>msg(x.message,true))}};$('saleSave').onclick=()=>saveSaleInvoice().catch(e=>msg(e.message,true));$('addressSave').onclick=()=>saveRecipient().catch(e=>msg(e.message,true));$('addressUidSearch').onclick=()=>findCustomerUid('addressUid').catch(e=>msg(e.message,true));$('addressUidVerify').onclick=openVies;$('runUidSearch').onclick=()=>findCustomerUid('runUid').catch(e=>msg(e.message,true));$('searchButton').onclick=()=>search().catch(e=>msg(e.message,true));$('search').onkeydown=e=>{if(e.key==='Enter')search().catch(x=>msg(x.message,true))};$('runSave').onclick=()=>saveRun().catch(e=>msg(e.message,true));$('paySave').onclick=savePayment;$('correctionSave').onclick=saveCorrection;$('mailOutlook').onclick=openInvoiceInOutlook;$('mailSend').onclick=sendInvoiceMail;$('correctionKind').onchange=()=>$('creditGrossLabel').classList.toggle('hide',$('correctionKind').value==='ST');$('periodButton').onclick=()=>showPeriods().catch(e=>msg(e.message,true));$('periodClose').onclick=closePeriod;$('periodValue').onchange=()=>loadPeriodSummary().catch(e=>msg(e.message,true));$('syncWw').onclick=async()=>{try{const d=await api('/api/outgoing/sync-ww',{method:'POST',body:'{}'});msg(`${d.imported} neue WW-OP übernommen · ${d.skipped} bereits vorhanden`);await loadNextNumber();if(selectedProject)await loadRuns()}catch(e){msg(e.message,true)}};$('settingsButton').onclick=()=>msg('Firmendaten werden in der nächsten Ansicht bearbeitbar; die WW-Stammdaten sind bereits vorbelegt.');document.addEventListener('visibilitychange',()=>{if(!document.hidden)loadNextNumber()});init().catch(e=>msg(e.message,true));})();
</script></body></html>'''


DEBTOR_OP_PAGE = r'''<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>KRISTINE · Debitoren-OP</title>
<style>
:root{--bg:#0b0e12;--card:#12171d;--card2:#171e26;--line:#2a3440;--text:#eef3f7;--muted:#9aabb9;--blue:#70a8ff;--green:#7bd99b;--red:#ff8c8c;--amber:#f5ca68}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.4 system-ui,-apple-system,Segoe UI,sans-serif}button,input,select,textarea{font:inherit}button{cursor:pointer;border:1px solid var(--line);border-radius:9px;background:#202a34;color:var(--text);padding:9px 12px;min-height:40px;font-weight:750}button.good{background:#17643d;border-color:#248656}button.warn{background:#624917;border-color:#8c6925}button.ghost{background:transparent}button:disabled{cursor:not-allowed;opacity:.45}.top{position:sticky;top:0;z-index:5;display:flex;justify-content:space-between;gap:12px;align-items:center;padding:12px 18px;background:#0d1217ee;border-bottom:1px solid var(--line)}.top h1{font-size:18px;margin:0}.top a{color:var(--text);text-decoration:none}.wrap{max-width:1900px;margin:auto;padding:14px}.summary{display:grid;grid-template-columns:repeat(5,minmax(150px,1fr));gap:10px}.card{background:var(--card);border:1px solid var(--line);border-radius:13px;padding:13px}.summary strong{display:block;margin-top:4px;font-size:21px}.muted{color:var(--muted)}.small{font-size:12px}.toolbar{display:flex;gap:8px;align-items:end;flex-wrap:wrap;margin:12px 0}.toolbar label{display:grid;gap:4px;color:var(--muted);font-size:12px}.toolbar input,.toolbar select{min-height:40px;border:1px solid var(--line);border-radius:9px;background:#0e1318;color:var(--text);padding:8px 10px}.toolbar input{min-width:280px}.group{margin:12px 0;border:1px solid var(--line);border-radius:12px;overflow:hidden}.group-head{display:flex;justify-content:space-between;gap:10px;padding:10px 12px;background:#19212a}.table-wrap{overflow:auto}table{width:100%;border-collapse:collapse;min-width:1560px}th,td{padding:9px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{color:var(--muted);font-size:11px;background:#0f1419}td.money,th.money{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.pill{display:inline-block;padding:2px 7px;border-radius:999px;background:#26323e;font-size:11px}.pill.ww{background:#243b59;color:#a9cbff}.pill.late{background:#54272a;color:#ffb0b0}.pill.due{background:#3e321d;color:#f4d489}.pill.blocked{background:#553d20;color:#ffd994}.actions{display:flex;gap:5px;justify-content:flex-end}.actions button{min-height:32px;padding:5px 8px;font-size:12px}.dunning{min-width:280px}.dunning-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.op-note{width:100%;min-height:45px;margin-top:6px;border:1px solid var(--line);border-radius:7px;background:#0e1318;color:var(--text);padding:6px 7px;resize:vertical}.lock{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--muted)}.lock input{width:auto}.op-rating{display:grid;grid-template-columns:72px 72px auto;gap:5px;min-width:230px;align-items:end}.op-rating label{display:grid;gap:3px;color:var(--muted);font-size:10px}.op-rating input{width:72px;min-height:32px;padding:5px 7px;border:1px solid var(--line);border-radius:7px;background:#0e1318;color:var(--text)}.op-rating button{min-height:32px;padding:5px 8px}.rating-value{margin-top:5px;color:var(--green);font-weight:800}.print-only{display:none}.empty{padding:35px;text-align:center;color:var(--muted)}.modal{position:fixed;inset:0;background:#000b;z-index:10;display:grid;place-items:center;padding:20px}.modal.hide,.hide{display:none}.modal>.card{width:min(520px,100%)}.modal label{display:grid;gap:4px;margin:9px 0;color:var(--muted);font-size:12px}.modal input{min-height:40px;border:1px solid var(--line);border-radius:9px;background:#0e1318;color:var(--text);padding:8px 10px}.modal-actions{display:flex;gap:8px;margin-top:14px}.message{position:fixed;right:14px;bottom:14px;padding:11px 14px;background:#173c29;border:1px solid #248656;border-radius:9px}.message.error{background:#54272a;border-color:#8b383e}@media(max-width:900px){.summary{grid-template-columns:1fr 1fr}.top{align-items:flex-start}.toolbar input{min-width:0;width:100%}}@media print{@page{size:A4 landscape;margin:9mm}html,body{background:#fff!important;color:#111!important;font-size:8.5pt}.top,.toolbar,.actions,.message,.modal,.screen-only{display:none!important}.print-only{display:block!important}.wrap{width:auto;max-width:none;margin:0;padding:0}.card{border-color:#aaa;background:#fff}.summary{grid-template-columns:repeat(5,1fr)}.group{margin:0;border:0;border-radius:0;overflow:visible!important;background:#fff!important;break-inside:auto;page-break-inside:auto}.group-head{background:#eee!important;color:#111!important;border:1px solid #aaa;border-bottom:0;padding:2mm 2.5mm}.table-wrap{overflow:visible!important}table{width:100%;min-width:0;table-layout:fixed}thead{display:table-header-group}tr{break-inside:avoid;page-break-inside:avoid}th{background:#eee!important;color:#333!important;font-size:7.5pt}th,td{border-color:#bbb;padding:1.7mm;overflow-wrap:anywhere}.pill{border:1px solid #777;background:#fff!important;color:#111!important}.dunning{min-width:0}.muted{color:#555!important}}
</style></head><body>
<header class="top"><div><a href="/">← KRISTINE</a><h1>Debitoren · Offene Posten</h1><div class="small muted"><strong id="connectorVersion">Brain-Version wird geprüft …</strong> · <span id="syncInfo">WW-Abgleich wird geprüft …</span></div></div><div><a href="/outgoing/invoices"><button class="ghost">Ausgangsrechnungen</button></a> <a href="/incoming/reconciliation"><button class="ghost">CAMT-Zahlungen</button></a> <button id="sync" class="ghost">Jetzt mit WW abgleichen</button> <button id="adjustHistory" class="ghost">Abzugshistorie</button> <button id="print" class="ghost">Liste drucken</button></div></header>
<main class="wrap"><section class="summary"><div class="card">Gesamt offen<strong id="total">–</strong></div><div class="card">Davon überfällig<strong id="overdue">–</strong></div><div class="card">Bewertet erwartet<strong id="forecastTotal">–</strong><span id="forecastInfo" class="small muted">noch keine Bewertung</span></div><div class="card">Kunden<strong id="customers">–</strong></div><div class="card">Rechnungen<strong id="count">–</strong></div></section><section class="toolbar"><label>Suche<input id="search" placeholder="Kunde, Rechnung oder Projekt"></label><label>Sortierung<select id="sort"><option value="due">Fälligkeit</option><option value="amount">Betrag absteigend</option><option value="customer">Kunde A–Z</option></select></label><label>Ansicht<select id="view"><option value="customer">Nach Kunden gruppiert</option><option value="list">Gesamtliste</option></select></label></section><section id="rows"><div class="empty">Offene Posten werden geladen …</div></section></main>
<div id="opAdjust" class="modal hide"><div class="card"><h2>OP-Rest ausbuchen</h2><div id="adjustTarget" class="muted"></div><label>Art<select id="adjustKind"><option value="skonto">Skonto</option><option value="deduction">Sonstiger Abzug</option><option value="rounding">Rundungsdifferenz</option></select></label><label>Bruttobetrag in Rechnungswährung<input id="adjustGross" inputmode="decimal"></label><label>Begründung (Pflicht)<input id="adjustReason" maxlength="1000"></label><p class="small muted">Kein Zahlungseingang. Der Rechnungsbeleg bleibt unverändert. Buchhalterische Behandlung separat prüfen.</p><div class="modal-actions"><button id="adjustSave" class="good">Abzug buchen</button><button id="adjustCancel">Abbrechen</button></div></div></div><div id="opHistory" class="modal hide"><div class="card" style="max-height:80vh;overflow:auto;width:min(760px,92vw)"><h2>Abzugshistorie</h2><div id="adjustRows"></div><button id="adjustHistoryClose">Schließen</button></div></div><div id="payment" class="modal hide"><div class="card"><h2>Zahlung zuordnen</h2><div id="payTarget" class="muted"></div><label>Zahlungsdatum<input id="payDate" type="date"></label><label>Betrag brutto<input id="payGross" inputmode="decimal"></label><label>Text / Referenz<input id="payRef" placeholder="z. B. Bankeingang"></label><div class="modal-actions"><button id="paySave" class="good">Zahlung buchen</button><button id="payCancel">Abbrechen</button></div></div></div><div id="message" class="message hide"></div>
<script>
(()=>{const $=id=>document.getElementById(id),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),money=n=>new Intl.NumberFormat('de-AT',{style:'currency',currency:'EUR'}).format(Number(n||0)),date=s=>{const m=String(s||'').match(/^(\d{4})-(\d{2})-(\d{2})/);return m?`${m[3]}.${m[2]}.${m[1]}`:(s||'–')},today=()=>new Date(Date.now()-new Date().getTimezoneOffset()*60000).toISOString().slice(0,10);let items=[],payItem=null;
function msg(t,error=false){const e=$('message');e.textContent=t;e.className='message'+(error?' error':'');setTimeout(()=>e.classList.add('hide'),4500)}async function api(url,opt={}){const r=await fetch(url,{cache:'no-store',headers:{'Content-Type':'application/json'},...opt}),d=await r.json();if(!r.ok||!d.ok)throw Error(d.error||'Fehler');return d}
async function loadConnectorVersion(){try{const d=await api('/status');$('connectorVersion').textContent='Brain '+String(d.version||'ohne Versionsnummer')}catch(_){$('connectorVersion').textContent='Brain-Version nicht erreichbar'}}
function sorted(xs){const mode=$('sort').value;xs=[...xs];if(mode==='amount')xs.sort((a,b)=>b.openGross-a.openGross||a.dueDate.localeCompare(b.dueDate));else if(mode==='customer')xs.sort((a,b)=>a.customer.localeCompare(b.customer,'de')||a.dueDate.localeCompare(b.dueDate));else xs.sort((a,b)=>a.dueDate.localeCompare(b.dueDate)||a.customer.localeCompare(b.customer,'de'));return xs}
function row(x){const status=x.isOverdue?`<span class="pill late">${x.overdueDays} Tage überfällig</span>`:'<span class="pill due">offen</span>',source=x.source==='WW'?'<span class="pill ww">WW</span>':'<span class="pill">KRISTINE</span>',pdf=x.pdfAvailable?`<a href="/api/outgoing/invoices/${x.invoiceId}/pdf" target="_blank"><button>PDF</button></a>`:'',mahn=x.dunningLevel?`Mahnung ${x.dunningLevel}${x.lastDunningDate?' · '+date(x.lastDunningDate):''}`:'Noch keine Mahnung',mahnPdf=x.lastDunningPdfAvailable?`<a href="/api/outgoing/dunnings/${x.lastDunningId}/pdf" target="_blank"><button>Mahnung PDF</button></a>`:'',next=x.isOverdue&&x.nextDunningLevel&&!x.dunningBlocked?`<button class="warn" data-dun="${x.invoiceId}" data-level="${x.nextDunningLevel}">Mahnung ${x.nextDunningLevel} erstellen</button>`:'',blocked=x.dunningBlocked?`<span class="pill blocked">Mahnsperre${x.wwDunningBlockedUntil?' bis '+date(x.wwDunningBlockedUntil):''}</span>`:'',manual=!!x.ratingManual;return `<tr><td>${status}</td><td>${date(x.dueDate)}<div class="small muted">RE ${date(x.issueDate)}</div></td><td><strong>${esc(x.customer)}</strong><div class="small muted">${esc(x.customerName||'')}</div></td><td><strong>${esc(x.invoiceNumber)}</strong><div class="small muted">${esc(x.kind)} · ${source}</div></td><td>${esc(x.projectNumber||'–')}<div class="small muted">${esc(x.projectTitle||x.runLabel||'')}</div></td><td class="money">${money(x.openGross)}<div class="small muted">von ${money(x.invoiceGross)}</div>${Number(x.adjustedGross)>0?`<div class="small muted">Abzug: ${money(x.adjustedGross)}</div>`:""}</td><td><div class="op-rating screen-only"><label>in Tagen<input type="number" min="0" max="3650" step="1" data-expected-days="${x.invoiceId}" value="${manual?Math.max(0,Number(x.expectedDays)):''}" placeholder="${Math.max(0,Number(x.expectedDays))}"></label><label>% Forderung<input type="number" min="0" max="100" step="1" data-expected-percent="${x.invoiceId}" value="${manual?Number(x.expectedPercent):''}" placeholder="100"></label><button data-rating-save="${x.invoiceId}">Speichern</button></div><div class="rating-value">${money(x.expectedAmount)} · ${manual?'bewertet':'automatisch 100 %'} · ${date(x.expectedDate)}</div></td><td class="dunning"><div class="dunning-line"><strong>${esc(mahn)}</strong>${blocked}</div><div class="dunning-line screen-only">${next}${mahnPdf}<label class="lock"><input type="checkbox" data-lock="${x.invoiceId}" ${x.dunningBlockedLocal?'checked':''}> Mahnsperre</label></div><textarea class="op-note screen-only" data-note="${x.invoiceId}" placeholder="Notiz zum offenen Posten">${esc(x.opNote||'')}</textarea><div class="print-only small">${x.opNote?'Notiz: '+esc(x.opNote):''}</div></td><td class="actions screen-only">${pdf}<button class="good" data-pay="${x.invoiceId}">Zahlung</button> <button data-adjust="${x.invoiceId}">Skonto / Abzug</button></td></tr>`}
function table(xs){return `<div class="table-wrap"><table><thead><tr><th>Status</th><th>Fällig / Rechnung</th><th>Kunde</th><th>Rechnung</th><th>Projekt</th><th class="money">Offen</th><th>OP-Bewertung</th><th>Mahnung / Notiz</th><th class="screen-only"></th></tr></thead><tbody>${xs.map(row).join('')}</tbody></table></div>`}
function render(){const q=$('search').value.trim().toLocaleLowerCase('de'),filtered=sorted(items.filter(x=>!q||[x.customer,x.customerName,x.invoiceNumber,x.projectNumber,x.projectTitle,x.runLabel,x.opNote].join(' ').toLocaleLowerCase('de').includes(q)));if(!filtered.length){$('rows').innerHTML='<div class="card empty">Keine passenden offenen Posten.</div>';return}if($('view').value==='list')$('rows').innerHTML=`<div class="group">${table(filtered)}</div>`;else{const groups=new Map();filtered.forEach(x=>{if(!groups.has(x.customerKey))groups.set(x.customerKey,[]);groups.get(x.customerKey).push(x)});$('rows').innerHTML=[...groups.values()].map(xs=>`<div class="group"><div class="group-head"><strong>${esc(xs[0].customer)}</strong><span>${xs.length} Rechnung(en) · <strong>${money(xs.reduce((s,x)=>s+x.openGross,0))}</strong></span></div>${table(xs)}</div>`).join('')}document.querySelectorAll('[data-adjust]').forEach(b=>b.onclick=()=>openAdjust(Number(b.dataset.adjust)));document.querySelectorAll('[data-pay]').forEach(b=>b.onclick=()=>openPayment(Number(b.dataset.pay)));document.querySelectorAll('[data-lock]').forEach(e=>e.onchange=()=>saveMeta(Number(e.dataset.lock),{dunningBlocked:e.checked},true));document.querySelectorAll('[data-note]').forEach(e=>e.onchange=()=>saveMeta(Number(e.dataset.note),{note:e.value},false));document.querySelectorAll('[data-rating-save]').forEach(b=>b.onclick=()=>saveRating(Number(b.dataset.ratingSave)));document.querySelectorAll('[data-dun]').forEach(b=>b.onclick=()=>createDunning(Number(b.dataset.dun),Number(b.dataset.level)))}
async function load(sync=false){const d=await api('/api/outgoing/open-items'+(sync?'?sync=1':''));items=d.items;$('total').textContent=money(d.totalOpen);$('overdue').textContent=money(d.totalOverdue);$('customers').textContent=d.customerCount;$('count').textContent=items.length;$('forecastTotal').textContent=money(d.forecast?.total||0);$('forecastInfo').textContent=(d.forecast?.ratedCount||0)+' manuell · '+(d.forecast?.unratedCount||0)+' automatisch';const s=d.lastWwSync;$('syncInfo').textContent=s.at?'Letzter WW-Abgleich: '+date(s.at)+' '+String(s.at).slice(11,16)+' Uhr':'Noch kein WW-Abgleich';render()}
let adjustItem=null;
function adjustLabel(k){return ({skonto:'Skonto',deduction:'Sonstiger Abzug',rounding:'Rundungsdifferenz'})[k]||k}
function openAdjust(id){adjustItem=items.find(x=>x.invoiceId===id);if(!adjustItem)return;const x=adjustItem;$('adjustTarget').textContent=x.customer+' · '+x.invoiceNumber+' · offen '+Number(x.openGross).toFixed(2)+' '+x.currency;$('adjustGross').value=Number(x.openGross).toFixed(2);$('adjustReason').value='';$('adjustKind').value='skonto';$('opAdjust').classList.remove('hide')}
$('adjustCancel').onclick=()=>$('opAdjust').classList.add('hide');
$('adjustSave').onclick=async()=>{if(!adjustItem)return;const x=adjustItem,reason=$('adjustReason').value.trim(),gross=$('adjustGross').value.trim();if(!reason||!gross){msg('Bitte Betrag und Begründung eingeben.',true);return}if(!confirm('Abzug buchen? Es wird kein Bankeingang erzeugt.'))return;const b=$('adjustSave');b.disabled=true;try{await api('/api/outgoing/op-adjustments',{method:'POST',body:JSON.stringify({invoiceId:x.invoiceId,expectedOpen:x.openGross,kind:$('adjustKind').value,gross,reason,confirmed:true})});$('opAdjust').classList.add('hide');msg('Abzug gebucht.');await load(false)}catch(e){msg(e.message,true)}finally{b.disabled=false}};
async function showAdjustHistory(){try{const d=await api('/api/outgoing/op-adjustments');$('adjustRows').innerHTML=d.items.map(x=>`<div style="padding:8px;border-bottom:1px solid #444"><strong>${esc(x.invoice_number)} · ${esc(x.customer_company||x.customer_name)}</strong><div>${esc(adjustLabel(x.kind))} · ${esc(x.gross)} ${esc(x.currency)} · ${esc(x.created_at)}</div><div>${esc(x.reason)}</div>${x.reversed_at?`<div>Storniert: ${esc(x.reversal_reason)}</div>`:`<button data-adjust-reverse="${x.id}">Stornieren</button>`}</div>`).join('')||'Keine Abzüge gebucht.';$('opHistory').classList.remove('hide');$('adjustRows').querySelectorAll('[data-adjust-reverse]').forEach(b=>b.onclick=async()=>{const reason=prompt('Begründung für Storno');if(!reason?.trim()||!confirm('Abzug stornieren?'))return;b.disabled=true;try{await api('/api/outgoing/op-adjustments',{method:'POST',body:JSON.stringify({reverseId:Number(b.dataset.adjustReverse),reason,confirmed:true})});await load(false);await showAdjustHistory()}catch(e){msg(e.message,true);b.disabled=false}})}catch(e){msg(e.message,true)}}
$('adjustHistory').onclick=showAdjustHistory;$('adjustHistoryClose').onclick=()=>$('opHistory').classList.add('hide');
function openPayment(id){const item=items.find(x=>x.invoiceId===id);if(!item)return;window.open('/konfipay','_blank');msg('Bankbewegung öffnen und '+item.invoiceNumber+' auswählen. Zahlungen werden gemeinsam mit dem Bankabgleich gebucht.')}
async function savePayment(){try{await api(`/api/outgoing/runs/${payItem.runId}/payments`,{method:'POST',body:JSON.stringify({invoiceId:payItem.invoiceId,paymentDate:$('payDate').value,gross:$('payGross').value,reference:$('payRef').value})});$('payment').classList.add('hide');msg('Zahlung wurde zugeordnet.');await load(false)}catch(e){msg(e.message,true)}}
async function saveMeta(id,payload,reload){try{await api(`/api/outgoing/invoices/${id}/debtor-meta`,{method:'PUT',body:JSON.stringify(payload)});msg(payload.note!==undefined?'Notiz gespeichert.':'Mahnsperre gespeichert.');if(reload)await load(false)}catch(e){msg(e.message,true);await load(false)}}
async function saveRating(id){const days=document.querySelector(`[data-expected-days="${id}"]`)?.value??'',percent=document.querySelector(`[data-expected-percent="${id}"]`)?.value??'';if((days==='')!==(percent==='')){msg('Bitte Tage und Prozent gemeinsam eingeben – oder beide Felder leeren.',true);return}try{await api(`/api/outgoing/invoices/${id}/debtor-meta`,{method:'PUT',body:JSON.stringify({expectedDays:days,expectedPercent:percent})});msg(days===''?'OP-Bewertung entfernt.':'OP-Bewertung gespeichert.');await load(false)}catch(e){msg(e.message,true);await load(false)}}
async function createDunning(id,level){if(!confirm(`Mahnung ${level} jetzt erstellen?`))return;try{const d=await api(`/api/outgoing/invoices/${id}/dunnings`,{method:'POST',body:JSON.stringify({dunningDate:today()})});msg(`Mahnung ${d.dunning.level} wurde erstellt.`);await load(false);window.open(d.pdfUrl,'_blank')}catch(e){msg(e.message,true)}}
$('search').oninput=render;$('sort').onchange=render;$('view').onchange=render;$('paySave').onclick=savePayment;$('payCancel').onclick=()=>$('payment').classList.add('hide');$('print').onclick=()=>{const old=$('view').value;$('view').value='list';render();setTimeout(()=>{window.print();$('view').value=old;render()},60)};$('sync').onclick=async()=>{try{const d=await api('/api/outgoing/sync-ww',{method:'POST',body:'{}'});msg(`${d.imported} neue WW-Rechnung(en) übernommen.`);await load(false)}catch(e){msg(e.message,true)}};loadConnectorVersion();load(true).catch(e=>msg(e.message,true));})();
</script></body></html>'''

#!/usr/bin/env python3
"""Download MBCCS task detail reports -> parse Excel -> upsert into mbccs_tasks.db"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import zipfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Iterable
from urllib.error import HTTPError
from urllib.parse import urlencode, urljoin
from urllib.request import HTTPCookieProcessor, Request, build_opener
from http.cookiejar import CookieJar

import openpyxl

BASE_URL = "http://10.201.0.155:8582"
LOGIN_PATH = "/cms_web/pages/login.xhtml"
REPORT_PATH = "/cms_web/rptDetailTheTasks.jsf"
DB_PATH = Path(__file__).resolve().parent / "mbccs_tasks.db"
DEFAULT_CREDENTIAL_FILE = Path.home() / ".codex-secrets" / "mbccs-credential.xml"

COLUMNS = [
    "customer_account", "customer_name", "service", "package", "customer_contract",
    "customer_address", "customer_phone", "create_task_date", "finish_date_expected",
    "appointment_date", "task_name", "task_type_group", "task_status",
    "technical_staff", "technical_unit", "branch", "finished_task_date",
    "finished_task_staff", "goods_supplies", "quantity", "serial",
    "sale_staff_code", "sale_staff_name", "onu_type", "survey_reality_result",
    "end_of_cabbox_code", "note", "reason_name", "sign_contract_status",
    "order_status_name", "total_hrs", "branches",
]

# Partner mapping: Technical Unit -> Partner name
PARTNER_MAP = {
    "MYT_YGN_TEAM01_Dagon": "VCC",
    "MYT_YGN_TEAM03_Thingangyun": "VCM",
    "MYT_YGN_TEAM04_Mayangone": "MKAS",
}
SITE_ID_LENGTH = 7  # chars to extract from CabBox Code
SITE_MAPPING_PATH = Path(__file__).resolve().parent / "Site Assign Mapping.xlsx"

# Cached site mapping {site_code_upper: {partner, township, team_name, contact}}
_SITE_MAPPING: dict[str, dict] | None = None


@dataclass
class Credential:
    username: str
    password: str


@dataclass
class ReportJob:
    status_value: str
    label: str


def load_site_mapping(path: Path | None = None) -> dict[str, dict]:
    """Load Site Assign Mapping.xlsx -> {site_code: {partner, township, team_name, contact}}"""
    fp = path or SITE_MAPPING_PATH
    if not fp.exists():
        print(f"  WARNING: Site mapping not found: {fp}")
        return {}
    wb = openpyxl.load_workbook(fp, read_only=True, data_only=True)
    ws = wb.active
    mapping: dict[str, dict] = {}
    for row in ws.iter_rows(min_row=2, values_only=True):
        if not row or row[0] is None:
            continue
        sc = str(row[1] or "").strip().upper()  # Site Code
        if not sc:
            continue
        mapping[sc] = {
            "partner": str(row[0] or "").strip(),
            "township": str(row[2] or "").strip(),
            "team_name": str(row[7] or "").strip(),
            "contact": str(row[8] or "").strip(),
        }
    wb.close()
    print(f"  OK: Loaded {len(mapping)} site mappings from {fp.name}")
    return mapping


def run_ps_json(cmd: str) -> dict:
    r = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or "PowerShell failed")
    out = r.stdout.strip()
    if out.startswith("\ufeff"):
        out = out.lstrip("\ufeff").strip()
    return json.loads(out)


def load_credential(path: Path) -> Credential:
    if not path.exists():
        env_u = os.environ.get("MBCCS_USERNAME", "").strip()
        env_p = os.environ.get("MBCCS_PASSWORD", "")
        if env_u and env_p:
            return Credential(env_u, env_p)
        raise FileNotFoundError(f"Credential file not found: {path}")

    ps_path = str(path).replace("'", "''")
    cmd = (
        f"$cred = Import-Clixml -LiteralPath '{ps_path}'; "
        "$obj = [pscustomobject]@{Username=$cred.UserName;Password=$cred.GetNetworkCredential().Password}; "
        "$obj | ConvertTo-Json -Compress"
    )
    data = run_ps_json(cmd)
    return Credential(data["Username"], data["Password"])


def make_req(opener, url: str, data: dict | None = None):
    encoded = None
    headers = {"User-Agent": "Mozilla/5.0 MBCCS downloader", "Accept": "*/*"}
    if data is not None:
        encoded = urlencode(data).encode("utf-8")
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    req = Request(url, data=encoded, headers=headers)
    try:
        return opener.open(req, timeout=120)
    except HTTPError as e:
        if e.code in (301, 302, 303, 307, 308):
            return e
        raise


def read_text(resp) -> str:
    return resp.read().decode("utf-8", errors="replace")


def first_group(pat: str, text: str, label: str) -> str:
    m = re.search(pat, text, re.DOTALL)
    if not m:
        raise RuntimeError(f"Could not find {label}")
    return m.group(1).replace("&amp;", "&")


def last_view_state(text: str) -> str:
    ms = re.findall(r'name="javax\.faces\.ViewState"[^>]*value="([^"]+)"', text, re.DOTALL)
    if not ms:
        raise RuntimeError("ViewState not found")
    return ms[-1]


def login(opener, cred: Credential):
    html = read_text(make_req(opener, urljoin(BASE_URL, LOGIN_PATH)))
    vs = last_view_state(html)
    action = first_group(r'<form[^>]*action="([^"]+)"', html, "login action")
    fid = first_group(r'<form\s+id="([^"]+)"[^>]*class="login100-form', html, "form id")
    body = {
        fid: fid, f"{fid}:username": cred.username, f"{fid}:password": cred.password,
        f"{fid}:j_idt15": "Login", "javax.faces.ViewState": vs,
    }
    resp = read_text(make_req(opener, urljoin(BASE_URL, action), body))
    if "logout" not in resp.lower():
        raise RuntimeError("Login failed")


def get_report_form(opener):
    html = read_text(make_req(opener, urljoin(BASE_URL, REPORT_PATH)))
    action = first_group(r'<form\s+id="proOfferFrm"[^>]*action="([^"]+)"', html, "form action")
    vs = last_view_state(html)
    fd = first_group(r'name="proOfferFrm:fromDateRptDetailTheTask_input"[^>]*value="([^"]*)"', html, "from date")
    td = first_group(r'name="proOfferFrm:toDateRptDetailTheTask_input"[^>]*value="([^"]*)"', html, "to date")
    return action, vs, fd, td


def download_excel(opener, action: str, vs: str, fd: str, td: str, job: ReportJob) -> bytes:
    body = {
        "proOfferFrm": "proOfferFrm",
        "proOfferFrm:taskStatusRptDetailTheTask_input": job.status_value,
        "proOfferFrm:fromDateRptDetailTheTask_input": fd,
        "proOfferFrm:toDateRptDetailTheTask_input": td,
        "proOfferFrm:serviceRptDetailTheTask_input": "",
        "proOfferFrm:taskNameRptDetailTheTask_input": "",
        "proOfferFrm:branchRptDetailTheTask_input": "",
        "proOfferFrm:techUnithRptDetailTheTask_input": "",
        "proOfferFrm:techStaffRptDetailTheTask_input": "",
        "proOfferFrm:accountRptDetailTheTask": "",
        "proOfferFrm:lbSaleStaffCode_input": "",
        "proOfferFrm:lbSaleStaffCode_hinput": "",
        "proOfferFrm:downloadExcelRptDetailTheTask": "",
        "javax.faces.ViewState": vs,
    }
    resp = make_req(opener, urljoin(BASE_URL, action), body)
    data = resp.read()
    ct = resp.headers.get("Content-Type", "")
    if "excel" not in ct.lower() and not data.startswith(b"PK"):
        # Might be HTML error page - save for debugging
        raise RuntimeError(f"Download for {job.label} not Excel: {ct}")
    return data


def parse_excel(data: bytes, report_type: str) -> list[dict]:
    """Parse Excel bytes into list of dicts matching COLUMNS order."""
    tmp = Path.cwd() / f".mbccs_parse_{report_type}.xlsx"
    try:
        tmp.write_bytes(data)
        wb = openpyxl.load_workbook(tmp, read_only=True, data_only=True)
        ws = wb.active

        rows = []
        for row in ws.iter_rows(min_row=1, values_only=False):
            vals = [c.value for c in row]
            if not vals or vals[0] is None:
                continue
            # Skip header rows (first 9 rows are header)
            if isinstance(vals[0], str) or vals[0] == "No.":
                # Check for header-like patterns
                if vals[0] in ("No.", "No") or (isinstance(vals[0], str) and "Report" in str(vals[0])):
                    continue
                if isinstance(vals[0], str) and not vals[0].replace(".", "").isdigit():
                    continue
                # It's a data row with string first col? unlikely but handle
            if not isinstance(vals[0], (int, float)):
                continue

            # Build dict
            row_data = {
                "customer_name": str(vals[1] or ""),
                "customer_account": str(vals[2] or ""),
                "service": str(vals[3] or ""),
                "package": str(vals[4] or ""),
                "customer_contract": str(vals[5] or ""),
                "customer_address": str(vals[6] or ""),
                "customer_phone": str(vals[7] or ""),
                "create_task_date": _serial_to_str(vals[8]),
                "finish_date_expected": _serial_to_str(vals[9]),
                "appointment_date": _serial_to_str(vals[10]),
                "task_name": str(vals[11] or ""),
                "task_type_group": str(vals[12] or ""),
                "task_status": str(vals[13] or ""),
                "technical_staff": str(vals[14] or ""),
                "technical_unit": str(vals[15] or ""),
                "branch": str(vals[16] or ""),
                "finished_task_date": _serial_to_str(vals[17] if len(vals) > 17 else None),
                "finished_task_staff": str(vals[18] if len(vals) > 18 else ""),
                "goods_supplies": str(vals[19] if len(vals) > 19 else ""),
                "quantity": str(vals[20] if len(vals) > 20 else ""),
                "serial": str(vals[21] if len(vals) > 21 else ""),
                "sale_staff_code": str(vals[22] if len(vals) > 22 else ""),
                "sale_staff_name": str(vals[23] if len(vals) > 23 else ""),
                "onu_type": str(vals[24] if len(vals) > 24 else ""),
                "survey_reality_result": str(vals[25] if len(vals) > 25 else ""),
                "end_of_cabbox_code": str(vals[26] if len(vals) > 26 else ""),
                "note": str(vals[27] if len(vals) > 27 else ""),
                "reason_name": str(vals[28] if len(vals) > 28 else ""),
                "sign_contract_status": str(vals[29] if len(vals) > 29 else ""),
                "order_status_name": str(vals[30] if len(vals) > 30 else ""),
                "total_hrs": float(vals[31]) if len(vals) > 31 and vals[31] is not None else 0.0,
                "branches": str(vals[32] if len(vals) > 32 else ""),
                "report_type": report_type,
            }
            # Compute partner from technical_unit
            tu = str(vals[15] or "").strip()
            row_data["partner"] = PARTNER_MAP.get(tu, tu)
            # Extract Site ID from CabBox Code (first 7 chars)
            cabbox = str(vals[26] or "").strip()
            site_id = cabbox[:SITE_ID_LENGTH] if len(cabbox) >= SITE_ID_LENGTH else cabbox
            row_data["site_id"] = site_id
            # Lookup Site Mapping (auto-load if not cached)
            global _SITE_MAPPING
            if _SITE_MAPPING is None:
                try:
                    _SITE_MAPPING = load_site_mapping()
                except Exception:
                    pass
            site_info = _SITE_MAPPING.get(site_id.upper()) if _SITE_MAPPING else None
            row_data["township"] = site_info["township"] if site_info else ""
            row_data["team_name"] = site_info["team_name"] if site_info else ""
            row_data["mapping_contact"] = site_info["contact"] if site_info else ""
            if site_info and site_info["partner"]:
                row_data["partner"] = site_info["partner"]
            # ── Common filters: Both Progress & Closed ──
            ttype = str(vals[12] or "").strip()
            svc = str(vals[3] or "").strip()
            if ttype != "Connecting Fixed BroadBand":
                continue
            if svc != "FTTH":
                continue

            # ── Closed: only exact "Finish Task" + non-blank serial ──
            task_name = str(vals[11] or "").strip()
            if report_type == "Closed":
                if task_name.lower() != "finish task":
                    continue
                serial_val = str(vals[21] or "").strip() if len(vals) > 21 else ""
                if not serial_val:
                    continue

            rows.append(row_data)

        wb.close()

        # Post-parse dedup for Finish Task records
        before = len(rows)
        finish_rows = [r for r in rows if r.get("task_name", "").lower().startswith("finish task")]
        non_finish = [r for r in rows if not r.get("task_name", "").lower().startswith("finish task")]
        # Keep Finish Task records that have a serial, dedup by serial
        seen = set()
        unique_finish = []
        for r in finish_rows:
            key = r.get("serial", "").strip()
            if not key:
                continue
            if key not in seen:
                seen.add(key)
                unique_finish.append(r)
        rows = non_finish + unique_finish
        dropped = before - len(rows)
        if dropped:
            print(f"  Dedup: removed {dropped} rows (Finish Task: blank/dup serial)")

        return rows
    finally:
        tmp.unlink(missing_ok=True)


def _serial_to_str(val):
    """Convert Excel serial date or string to readable date string."""
    if val is None:
        return ""
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(val, (int, float)):
        # Excel serial date: days since 1899-12-30
        from datetime import timedelta
        base = datetime(1899, 12, 30)
        d = base + timedelta(days=float(val))
        return d.strftime("%Y-%m-%d %H:%M:%S")
    return str(val)


def upsert_to_sqlite(rows: list[dict]):
    """Insert/update records in mbccs_tasks.db. DELETE all with same report_type first."""
    db_path = str(DB_PATH)
    report_type = rows[0]["report_type"] if rows else ""

    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    cur.execute("""
        CREATE TABLE IF NOT EXISTS tasks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_account TEXT,
            customer_name TEXT,
            service TEXT,
            package TEXT,
            customer_contract TEXT,
            customer_address TEXT,
            customer_phone TEXT,
            create_task_date TEXT,
            finish_date_expected TEXT,
            appointment_date TEXT,
            task_name TEXT,
            task_type_group TEXT,
            task_status TEXT,
            technical_staff TEXT,
            technical_unit TEXT,
            branch TEXT,
            finished_task_date TEXT,
            finished_task_staff TEXT,
            goods_supplies TEXT,
            quantity TEXT,
            serial TEXT,
            sale_staff_code TEXT,
            sale_staff_name TEXT,
            onu_type TEXT,
            survey_reality_result TEXT,
            end_of_cabbox_code TEXT,
            note TEXT,
            reason_name TEXT,
            sign_contract_status TEXT,
            order_status_name TEXT,
            total_hrs REAL DEFAULT 0,
            branches TEXT,
            report_type TEXT,
            partner TEXT DEFAULT '',
            site_id TEXT DEFAULT '',
            township TEXT DEFAULT '',
            team_name TEXT DEFAULT '',
            mapping_contact TEXT DEFAULT '',
            created_at TEXT DEFAULT (datetime('now','localtime'))
        )
    """)

    # Create indexes
    cur.execute("CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(task_status)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_tasks_report_type ON tasks(report_type)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_tasks_partner ON tasks(partner)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_tasks_site_id ON tasks(site_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS idx_tasks_finished_date ON tasks(finished_task_date)")

    # For In_Progress: delete old, insert fresh (data changes over time)
    # For Closed: insert with dedup by serial to avoid duplicates
    keys = list(rows[0].keys())
    placeholders = ",".join(["?"] * len(keys))

    if report_type == 'In_Progress':
        cur.execute("DELETE FROM tasks WHERE report_type = ?", (report_type,))
        for r in rows:
            vals = list(r.values())
            cur.execute(f"INSERT INTO tasks ({','.join(keys)}) VALUES ({placeholders})", vals)
    else:
        # Closed: insert only if serial doesn't exist yet
        for r in rows:
            vals = list(r.values())
            serial_val = vals[keys.index('serial')] if 'serial' in keys else ''
            if serial_val:
                existing = cur.execute("SELECT id FROM tasks WHERE serial=? AND report_type=?", (serial_val, report_type)).fetchone()
                if existing:
                    continue
            cur.execute(f"INSERT INTO tasks ({','.join(keys)}) VALUES ({placeholders})", vals)

    count = cur.rowcount if cur.rowcount > 0 else len(rows)
    conn.commit()
    conn.close()
    print(f"  Upserted {len(rows)} {report_type} records to {db_path}")


def parse_args(argv: Iterable[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Download MBCCS Excel -> SQLite")
    p.add_argument("--credential-file", type=Path, default=DEFAULT_CREDENTIAL_FILE)
    p.add_argument("--db", type=Path, default=DB_PATH)
    p.add_argument("--site-mapping", type=Path, default=SITE_MAPPING_PATH)
    p.add_argument("--from", dest="from_date", type=str, default=None,
        help="Override from date (DD/MM/YYYY)")
    p.add_argument("--to", dest="to_date", type=str, default=None,
        help="Override to date (DD/MM/YYYY)")
    return p.parse_args(list(argv))


def main(argv: Iterable[str] = sys.argv[1:]) -> int:
    args = parse_args(argv)
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)

    print(f"[{datetime.now():%H:%M:%S}] MBCCS Downloader starting...")

    # Load site mapping (cache in module global)
    global _SITE_MAPPING
    _SITE_MAPPING = load_site_mapping(args.site_mapping)

    cred = load_credential(args.credential_file)
    opener = build_opener(HTTPCookieProcessor(CookieJar()))
    login(opener, cred)
    form_action, view_state, from_date, to_date = get_report_form(opener)
    # Override dates if provided via CLI
    if args.from_date:
        from_date = args.from_date
    if args.to_date:
        to_date = args.to_date
    print(f"  Date range: {from_date} -> {to_date}")

    jobs = [
        ReportJob("2", "In_Progress"),
        ReportJob("5", "Closed"),
    ]

    for job in jobs:
        print(f"  Downloading {job.label}...", end=" ", flush=True)
        try:
            excel_data = download_excel(opener, form_action, view_state, from_date, to_date, job)
            print(f"{len(excel_data)} bytes", flush=True)

            print(f"  Parsing {job.label}...", end=" ", flush=True)
            rows = parse_excel(excel_data, job.label)
            print(f"{len(rows)} rows", flush=True)

            if rows:
                upsert_to_sqlite(rows)
        except Exception as e:
            print(f"FAILED: {e}")
            # Continue with other job

    # Print stats
    try:
        conn = sqlite3.connect(str(DB_PATH))
        cur = conn.cursor()
        cur.execute("SELECT report_type, COUNT(*) FROM tasks GROUP BY report_type")
        for rt, cnt in cur.fetchall():
            print(f"  DB: {rt} = {cnt}")
        cur.execute("SELECT COUNT(*) FROM tasks")
        print(f"  DB Total: {cur.fetchone()[0]} records")
        conn.close()
    except Exception as e:
        print(f"  DB stats error: {e}")

    print(f"[{datetime.now():%H:%M:%S}] Done.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

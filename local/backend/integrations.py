"""Import signed snapshots and consume the Registrar and holiday services."""
import csv
import hashlib
import hmac
import io
import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from urllib.parse import urlencode, urlsplit
from zoneinfo import ZoneInfo

from defusedxml import ElementTree
from defusedxml.common import DefusedXmlException

from .programs import LIBRARY_PROGRAMS, REGISTRAR_PROGRAMS
from .store import audit, connection, now, set_status

MAX_FILE_SIZE = 2 * 1024 * 1024
ID_PATTERN = re.compile(r"[0-9]{4}-[0-9]{5}", re.ASCII)
EMAIL_PATTERN = re.compile(r"[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9.-]+\.[a-z]{2,}", re.ASCII)
DATE_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}", re.ASCII)
MANILA = ZoneInfo("Asia/Manila")
CSV_FIELDS = {"StudentNo", "Name", "Term", "Assessed", "Paid", "Balance", "LastPaymentDate"}
XML_FIELDS = {"name", "studentNo", "program", "yearLevel", "email", "lastBorrowed", "unreturnedBooks", "unpaidFines"}
FILES = {"library": ("library_export_", ".xml"), "accounting": ("accounting_balances_", ".csv")}
NAME = re.compile(r"[\w.'’ -]+, [\w.'’ -]+", re.UNICODE)

class IntegrationError(ValueError):
    """User-facing validation or upstream failure."""

class UpstreamError(IntegrationError):
    def __init__(self, status, retry_after):
        super().__init__(f"Upstream returned HTTP {status}.")
        self.status = status
        self.retry_after = retry_after

def strict_json(text):
    def unique(items):
        mapping = dict(items)
        if len(items) != len(mapping):
            raise ValueError("Duplicate JSON field")
        return mapping
    return json.loads(text, object_pairs_hook=unique)

def parse_date(value):
    if not isinstance(value, str) or not DATE_PATTERN.fullmatch(value):
        raise ValueError("Expected a date in YYYY-MM-DD format.")
    return date.fromisoformat(value)

def checked_id(value):
    if not isinstance(value, str) or not ID_PATTERN.fullmatch(value):
        raise ValueError("Invalid student ID.")
    return value

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def http_json(url, headers=None):
    target = urlsplit(url)
    if target.scheme != "https" and not (target.scheme == "http" and target.hostname in {"127.0.0.1", "localhost", "::1"}):
        raise IntegrationError("The upstream address must use HTTPS or a local mock.")
    request = urllib.request.Request(url, headers={"Accept": "application/json", **(headers or {})})
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=5) as response:
            raw = response.read(MAX_FILE_SIZE + 1)
            if len(raw) > MAX_FILE_SIZE:
                raise IntegrationError("The upstream response is too large.")
            return strict_json(raw)
    except urllib.error.HTTPError as error:
        raise UpstreamError(error.code, error.headers.get("Retry-After", "1")) from error
    except (urllib.error.URLError, TimeoutError) as error:
        raise IntegrationError("Upstream connection failed or timed out.") from error
    except IntegrationError:
        raise
    except (UnicodeError, ValueError) as error:
        raise IntegrationError("Upstream response was not valid JSON.") from error

def registrar_page(get, url, key):
    for attempt in range(3):
        try:
            return get(url, {"X-API-Key": key})
        except UpstreamError as error:
            if error.status not in {429, 502, 503, 504} or attempt == 2:
                raise
            delay = int(error.retry_after) if error.retry_after.isascii() and error.retry_after.isdigit() else 1
            time.sleep(min(delay, 2))

def sync_registrar(path=None, *, get=http_json):
    base = os.environ.get("REGISTRAR_URL", "http://127.0.0.1:3101/api/v1/students")
    key = os.environ["REGISTRAR_KEY"]
    roster = {}
    emails = set()
    for page in range(1, 101):
        response = registrar_page(get, f"{base}?{urlencode({'page': page, 'size': 20})}", key)
        if (not isinstance(response, dict) or not isinstance(response.get("data"), list)
            or type(response.get("has_next")) is not bool or response.get("page") != page
            or response.get("size") != 20 or type(response.get("total")) is not int):
            raise IntegrationError("Registrar response does not match the roster schema.")
        for row in response["data"]:
            try:
                student_id = checked_id(row["student_id"])
                first, last, middle = (row[field] for field in ("first_name", "last_name", "middle_initial"))
                program, code, year, email, status = (row[field] for field in ("program_name", "program_code", "year_level", "email", "status"))
                if (not all(isinstance(part, str) and 1 <= len(part.strip()) <= 60 and all(ord(char) >= 32 for char in part)
                            for part in (first, last)) or not isinstance(middle, str) or not re.fullmatch(r"[A-Z]?", middle)
                    or code not in REGISTRAR_PROGRAMS or program != REGISTRAR_PROGRAMS[code] or type(year) is not int or not 1 <= year <= 6
                    or not isinstance(email, str) or not EMAIL_PATTERN.fullmatch(email)
                    or status not in {"ENROLLED", "LOA", "INACTIVE"} or student_id in roster or email in emails):
                    raise ValueError
            except (KeyError, TypeError, ValueError) as error:
                raise IntegrationError("Registrar response contains an invalid or duplicate student.") from error
            name = " ".join(part for part in (first.strip(), f"{middle}." if middle else "", last.strip()) if part)
            roster[student_id] = (student_id, name, program, year, email, status == "ENROLLED")
            emails.add(email)
        if not response["has_next"]:
            if len(roster) != response["total"]:
                raise IntegrationError("Registrar pagination did not return all records.")
            break
    else:
        raise IntegrationError("Registrar pagination exceeded the request limit.")
    if not roster:
        raise IntegrationError("Registrar response was empty. Existing records were kept.")
    with connection(path, write=True) as db:
        previous = {row["id"] for row in db.execute("SELECT id FROM students WHERE active=1")}
        db.executemany(
            """INSERT INTO students VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name, program=excluded.program, year=excluded.year,
            email=excluded.email, active=excluded.active""",
            roster.values(),
        )
        for student_id in previous - roster.keys():
            db.execute("UPDATE students SET active=0 WHERE id=?", (student_id,))
            audit(db, "registrar-sync", "INACTIVE", "Missing from current roster.", student_id, "registrar")
        for student_id, _, _, _, _, active in roster.values():
            prior_override = db.execute("SELECT source FROM office_status WHERE student_id=? AND office='registrar'", (student_id,)).fetchone()
            if active and prior_override and prior_override["source"] == "staff":
                continue
            set_status(db, student_id, "registrar", "CLEARED" if active else "HOLD",
                       "Active enrollment verified." if active else "Student record is inactive.",
                       "registrar-sync", "registrar-api")
        audit(db, "registrar-sync", "ROSTER_SYNC", f"{len(roster)} roster records received.")
    return len(roster)

def deadline(path=None, *, start=None, days=None, get=http_json):
    start = start or parse_date(os.environ.get("HUB_TERM_START", "2026-12-07"))
    days = days if days is not None else int(os.environ.get("HUB_WORKING_DAYS", "10"))
    if not 1 <= days <= 60:
        raise ValueError("Working days must be between 1 and 60.")
    stale = False
    seen = {}
    today = datetime.now(MANILA).date()
    current = start
    remaining = days
    while remaining:
        current += timedelta(days=1)
        if current.weekday() >= 5:
            continue
        if current.year not in seen:
            with connection(path) as db:
                entry = db.execute("SELECT data, fetched FROM holidays WHERE year=?", (current.year,)).fetchone()
            if entry and (today - date.fromisoformat(entry["fetched"])).days < 7:
                seen[current.year] = set(json.loads(entry["data"]))
            else:
                try:
                    remote = get(f"https://date.nager.at/api/v3/PublicHolidays/{current.year}/PH")
                    if not isinstance(remote, list) or not remote:
                        raise ValueError
                    dates = sorted({parse_date(item["date"]).isoformat() for item in remote
                                    if item["countryCode"] == "PH" and item["global"] is True})
                    if not dates or any(parse_date(item).year != current.year for item in dates):
                        raise ValueError
                except (IntegrationError, ValueError, KeyError, TypeError) as error:
                    if not entry:
                        raise IntegrationError("Philippine holiday dates are unavailable. No deadline was calculated.") from error
                    dates = json.loads(entry["data"])
                    stale = True
                else:
                    with connection(path, write=True) as db:
                        db.execute(
                            """INSERT INTO holidays VALUES (?, ?, ?)
                            ON CONFLICT(year) DO UPDATE SET data=excluded.data, fetched=excluded.fetched""",
                            (current.year, json.dumps(dates), today.isoformat()),
                        )
                seen[current.year] = set(dates)
        if current.isoformat() not in seen[current.year]:
            remaining -= 1
    return {"date": current.isoformat(), "start": start.isoformat(), "working_days": days,
            "source": "Nager.Date", "cached_fallback": stale}

def sign_manifest(fields, key):
    raw = json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()
    return hmac.new(key.encode(), raw, hashlib.sha256).hexdigest()

def bounded_read(path):
    with path.open("rb") as handle:
        data = handle.read(MAX_FILE_SIZE + 1)
    if len(data) > MAX_FILE_SIZE:
        raise IntegrationError("File exceeds the 2 MB size limit.")
    return data

def verify_manifest(file, data, raw_manifest, key):
    try:
        manifest = strict_json(raw_manifest)
        if not isinstance(manifest, dict) or set(manifest) != {"file", "source", "created_at", "record_count", "nonce", "sha256", "signature"}:
            raise ValueError
        fields = {name: val for name, val in manifest.items() if name != "signature"}
        prefix, extension = FILES[fields["source"]]
        created = datetime.fromisoformat(fields["created_at"])
        exported = created.astimezone(MANILA).date()
        if (created.tzinfo is None or not isinstance(fields["nonce"], str) or not re.fullmatch(r"[0-9a-f]{32}", fields["nonce"])
            or fields["file"] != file.name or file.name != f"{prefix}{exported.isoformat()}{extension}"
            or created > datetime.now(MANILA) or not isinstance(manifest["signature"], str)
            or not isinstance(fields["sha256"], str) or type(fields["record_count"]) is not int
            or not 0 <= fields["record_count"] <= 50000):
            raise ValueError
        trusted = [key]
        if os.environ.get("HUB_DEMO") == "1" and os.environ.get("HUB_STARTER_IMPORT_KEY"):
            trusted.append(os.environ["HUB_STARTER_IMPORT_KEY"])
        if not any(hmac.compare_digest(manifest["signature"], sign_manifest(fields, item)) for item in trusted):
            raise IntegrationError("Manifest signature does not match.")
        if not hmac.compare_digest(fields["sha256"], hashlib.sha256(data).hexdigest()):
            raise IntegrationError("File digest does not match the signed manifest.")
        return {**fields, "office": fields["source"], "exported": exported.isoformat()}
    except IntegrationError:
        raise
    except (TypeError, KeyError, ValueError) as error:
        raise IntegrationError("Manifest is malformed or its fields do not match the export.") from error

def csv_records(data, _exported):
    reader = csv.DictReader(io.StringIO(data.decode("utf-8-sig"), newline=""), strict=True)
    fields = reader.fieldnames or []
    if len(fields) != len(CSV_FIELDS) or set(fields) != CSV_FIELDS:
        raise IntegrationError("Accounting CSV headers differ from the supported schema.")
    yield from ((reader.line_num, row) for row in reader)

def xml_records(data, exported):
    root = ElementTree.fromstring(data)
    if (root.tag != "borrowers" or set(root.attrib) != {"branch", "exported"} or root.attrib["exported"] != exported
        or not root.attrib["branch"].strip() or (root.text or "").strip()):
        raise IntegrationError("Library XML root differs from the supported schema or export date.")
    for index, element in enumerate(root, 1):
        children = list(element)
        if (element.tag != "borrower" or set(element.attrib) != {"card"} or not re.fullmatch(r"LIB-[0-9]{4,}", element.attrib["card"])
            or (element.text or "").strip() or len(children) != len(XML_FIELDS) or {x.tag for x in children} != XML_FIELDS
            or any(x.attrib or len(x) or (x.tail or "").strip() for x in children)
            or (element.tail or "").strip()):
            yield index, {}
            continue
        yield index, {x.tag: x.text or "" for x in children}

def money(value):
    if not isinstance(value, str) or not re.fullmatch(r"(?:[0-9]{1,9}|[0-9]{1,3}(?:,[0-9]{3}){1,2})(?:\.[0-9]{1,2})?", value, re.ASCII):
        raise ValueError("Invalid nonnegative amount.")
    return Decimal(value.replace(",", ""))

def mapped_record(fields, row, known):
    office = fields["office"]
    if set(row) != (XML_FIELDS if office == "library" else CSV_FIELDS) or any(value is None for value in row.values()):
        raise ValueError("Unexpected or missing fields.")
    library = office == "library"
    identifier = row["studentNo" if library else "StudentNo"].strip()
    errors = []
    def validate(action, problem):
        try:
            return action()
        except ValueError:
            errors.append(problem)
            return None
    student_id = validate(lambda: checked_id(identifier), "Invalid student ID.")
    if student_id and student_id not in known:
        errors.append("Student ID is absent from the active Registrar roster.")
    if library:
        if not NAME.fullmatch(row["name"].strip()) or len(row["name"]) > 100:
            errors.append("Library name must use LAST, First M. format.")
        program_code = row["program"].strip().upper()
        if program_code not in LIBRARY_PROGRAMS:
            errors.append("Unknown Library program code.")
        elif student_id in known and REGISTRAR_PROGRAMS[LIBRARY_PROGRAMS[program_code]] != known[student_id]:
            errors.append("Library program differs from the Registrar record.")
        if row["yearLevel"] not in {"1", "2", "3", "4", "5", "6"} or not EMAIL_PATTERN.fullmatch(row["email"].strip()):
            errors.append("Invalid Library year level or email.")
        if not re.fullmatch(r"[0-9]{2}/[0-9]{2}/[0-9]{4}", row["lastBorrowed"]):
            errors.append("Invalid Library borrowing date.")
        else:
            validate(lambda: datetime.strptime(row["lastBorrowed"], "%m/%d/%Y"), "Invalid Library borrowing date.")
        books = row["unreturnedBooks"].strip()
        if not re.fullmatch(r"[0-9]{1,3}", books, re.ASCII):
            errors.append("Invalid unreturned book count.")
        fine = validate(lambda: money(row["unpaidFines"].strip()), "Invalid nonnegative Library fine.")
        if errors:
            raise ValueError(" ".join(errors))
        count = int(books)
        return student_id, "HOLD" if count or fine else "CLEARED", (
            f"Unreturned books: {count}. Library fines: ₱{fine:,.2f}." if count or fine else "Books returned and fines settled."
        )
    if not NAME.fullmatch(row["Name"].strip()) or len(row["Name"]) > 100:
        errors.append("Invalid Accounting name format.")
    if row["Term"] != os.environ.get("HUB_ACCOUNTING_TERM", "1S 2026-2027"):
        errors.append("Accounting record is for a different term.")
    if row["LastPaymentDate"].strip():
        validate(lambda: parse_date(row["LastPaymentDate"].strip()), "Invalid last payment date.")
    amounts = {name: validate(lambda: money(row[name].strip()), f"Invalid nonnegative {name.lower()} amount.")
               for name in ("Assessed", "Paid", "Balance")}
    if all(value is not None for value in amounts.values()) and amounts["Assessed"] - amounts["Paid"] != amounts["Balance"]:
        errors.append("Assessed minus paid does not equal the balance.")
    if errors:
        raise ValueError(" ".join(errors))
    balance = amounts["Balance"]
    return student_id, "HOLD" if balance else "CLEARED", f"Outstanding balance: ₱{balance:,.2f}." if balance else "No outstanding balance."

def import_file(file, manifest, path=None):
    file = Path(file)
    data = bounded_read(file)
    fields = verify_manifest(file, data, bounded_read(Path(manifest)), os.environ["HUB_IMPORT_KEY"])
    parse = xml_records if fields["office"] == "library" else csv_records
    try:
        raw = list(parse(data, fields["exported"]))
    except (ElementTree.ParseError, DefusedXmlException, csv.Error, UnicodeError) as error:
        raise IntegrationError("File cannot be parsed safely in the expected format.") from error
    if len(raw) != fields["record_count"]:
        raise IntegrationError("The parsed record count does not match the signed manifest.")
    with connection(path, write=True) as db:
        if db.execute("SELECT 1 FROM imports WHERE nonce=? OR (office=? AND digest=?)",
                      (fields["nonce"], fields["office"], fields["sha256"])).fetchone():
            raise IntegrationError("Replayed import rejected.")
        if db.execute("SELECT 1 FROM imports WHERE office=? AND exported>?",
                      (fields["office"], fields["exported"])).fetchone():
            raise IntegrationError("Export is older than the last accepted snapshot.")
        known = {row["id"]: row["program"] for row in db.execute("SELECT id, program FROM students WHERE active=1")}
        if not known:
            raise IntegrationError("The active Registrar roster must be synchronized first.")
        id_field = "studentNo" if fields["office"] == "library" else "StudentNo"
        identifiers = {}
        for _, row in raw:
            student_id = (row.get(id_field) or "").strip()
            identifiers[student_id] = identifiers.get(student_id, 0) + 1
        accepted = rejected = 0
        for number, row in raw:
            problems = []
            if identifiers.get((row.get(id_field) or "").strip(), 0) > 1 and row.get(id_field):
                problems.append("Duplicate student ID in the same file.")
            try:
                student_id, status, reason = mapped_record(fields, row, known)
            except ValueError as error:
                problems.append(str(error))
            if problems:
                db.execute("INSERT INTO rejects(filename, row_number, reason, occurred) VALUES (?, ?, ?, ?)",
                           (file.name, number, " ".join(problems), now()))
                rejected += 1
                continue
            set_status(db, student_id, fields["office"], status, reason, "import-script", fields["office"] + "-export")
            accepted += 1
        db.execute("INSERT INTO imports VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                   (fields["nonce"], fields["office"], file.name, fields["sha256"], fields["exported"], accepted, rejected, now()))
        audit(db, "import-script", "IMPORT", f"{file.name}: {accepted} accepted, {rejected} rejected.", office=fields["office"])
    return accepted, rejected

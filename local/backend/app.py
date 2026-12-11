"""HTTP boundary for the clearance portal."""
import base64
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import time
from functools import wraps
from pathlib import Path
from xml.etree.ElementTree import Element, SubElement, tostring

import qrcode
from flask import Flask, Response, g, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException
from werkzeug.security import check_password_hash, generate_password_hash

from .automation import run_imports
from .demo import DEMO_EMAILS
from .integrations import EMAIL_PATTERN, ID_PATTERN, IntegrationError, deadline, strict_json, sync_registrar
from .programs import CATALOG
from .store import OFFICES, audit, clearance, connection, initialize, mask, now, revision, set_status

ROOT = Path(__file__).resolve().parents[1]
COOKIE = "dnsc_session"
SESSION_LIFETIME = 8 * 60 * 60
SLIP_LIFETIME = 7 * 24 * 60 * 60
DUMMY_HASH = generate_password_hash(secrets.token_urlsafe(32), method="pbkdf2:sha256:600000")

class ApiError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message

def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()

def slip_signature(nonce):
    key = os.environ["HUB_SLIP_KEY"].encode()
    raw = hmac.new(key, f"dnsc-clearance-v1:{nonce}".encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")

def require(*roles):
    def decorate(view):
        @wraps(view)
        def scoped(*args, **kwargs):
            if g.user is None:
                raise ApiError(401, "Sign in to continue.")
            if g.user["role"] not in roles:
                raise ApiError(403, "This action is unavailable for your role.")
            return view(*args, **kwargs)
        return scoped
    return decorate

def body(required, optional=()):
    if request.mimetype != "application/json":
        raise ApiError(415, "Send a JSON request body.")
    if not request.content_length or request.content_length > 8192:
        raise ApiError(400, "Send a JSON object of at most 8 KB.")
    try:
        payload = strict_json(request.get_data())
    except (ValueError, UnicodeError) as error:
        raise ApiError(400, "Invalid JSON body.") from error
    if not isinstance(payload, dict) or not set(required) <= payload.keys() <= set(required) | set(optional):
        raise ApiError(400, "The request contains missing or unsupported fields.")
    return payload

def string(payload, field, maximum, *, optional=False):
    value = payload.get(field, "")
    if (not isinstance(value, str) or len(value) > maximum
        or any(ord(character) < 32 or ord(character) == 127 for character in value)
        or (not optional and not value.strip())):
        raise ApiError(400, f"Invalid {field.replace('_', ' ')}.")
    return value.strip()

def student_record(db, student_id):
    if not ID_PATTERN.fullmatch(student_id):
        raise ApiError(400, "Invalid student ID format.")
    student = db.execute("SELECT * FROM students WHERE id=? AND active=1", (student_id,)).fetchone()
    if student is None:
        raise ApiError(404, "Active student not found.")
    return dict(student)

def actor(user):
    return {key: user[key] for key in ("email", "role", "student_id", "office")}

def create_app(config=None):
    for name in ("HUB_SLIP_KEY", "HUB_IMPORT_KEY", "REGISTRAR_KEY"):
        if len(os.environ.get(name, "")) < 24:
            raise RuntimeError(f"Configure a strong {name} before starting the Hub.")
    app = Flask(__name__, static_folder=None)
    app.config.update(
        DB=os.environ.get("HUB_DB", "runtime/hub.sqlite3"),
        DROP=os.environ.get("HUB_DROP", "runtime/drop_folder"),
        DEMO=os.environ.get("HUB_DEMO") == "1",
        SECURE_COOKIE=os.environ.get("HUB_COOKIE_SECURE", "1") == "1",
        PREVIEW_COOKIE=os.environ.get("HUB_PREVIEW_COOKIE") == "1",
        PUBLIC_URL=os.environ.get("HUB_PUBLIC_URL", "").rstrip("/"),
        MAX_CONTENT_LENGTH=8192,
    )
    if config:
        app.config.update(config)
    preview_cookie = app.config["PREVIEW_COOKIE"]
    if preview_cookie and not app.config["SECURE_COOKIE"]:
        raise RuntimeError("Embedded preview cookies require HTTPS.")
    cookie = "__Host-dnsc_preview" if preview_cookie else COOKIE
    cookie_options = {
        "secure": app.config["SECURE_COOKIE"], "httponly": True, "path": "/",
        "samesite": "None" if preview_cookie else "Strict", "partitioned": preview_cookie,
    }
    initialize(app.config["DB"])

    def db_session(*, write=False):
        return connection(app.config["DB"], write=write)

    @app.errorhandler(ApiError)
    def api_error(error):
        return jsonify(error=error.message), error.status

    @app.errorhandler(HTTPException)
    def http_error(error):
        if request.path.startswith("/api/"):
            return jsonify(error=error.description), error.code
        return error

    @app.before_request
    def validate_request():
        g.user = None
        if not request.path.startswith("/api/"):
            return
        allowed = {"format"} if request.path == "/api/reports" else set()
        if set(request.args) - allowed or any(len(request.args.getlist(key)) != 1 for key in request.args):
            raise ApiError(400, "Unsupported or repeated query parameter.")
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            origin = request.headers.get("Origin")
            trusted = {request.host_url.rstrip("/"), app.config["PUBLIC_URL"]}
            if request.headers.get("Sec-Fetch-Site") == "cross-site" or (origin and origin not in trusted):
                raise ApiError(403, "Cross-site requests are unavailable.")
        token = request.cookies.get(cookie, "")
        if re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            with db_session() as db:
                g.user = db.execute(
                    """SELECT users.* FROM sessions JOIN users USING(email)
                    LEFT JOIN students ON students.id=users.student_id
                    WHERE token_hash=? AND expires>? AND (role!='student' OR students.active=1)""",
                    (digest(token), int(time.time())),
                ).fetchone()

    @app.after_request
    def secure_headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
            "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'"
        )
        if request.path.startswith("/api/") or request.path == "/":
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.get("/")
    def index():
        return send_from_directory(ROOT, "index.html")

    @app.get("/<name>")
    def static_files(name):
        if name not in {"app.js", "icons.js", "styles.css", "manifest.webmanifest", "sw.js", "offline.html"}:
            raise ApiError(404, "File not found.")
        return send_from_directory(ROOT, name)

    @app.get("/assets/<name>")
    def assets(name):
        return send_from_directory(ROOT / "assets", name)

    @app.get("/project/<name>")
    def project_resource(name):
        if not app.config["DEMO"] or name not in {"IT312-technical-documentation.pdf", "DNSC-e-Clearance-Hub-source.zip"}:
            raise ApiError(404, "Project resource not found.")
        return send_from_directory(ROOT / "docs", name, as_attachment=True)

    @app.get("/api/programs")
    def program_catalog():
        return jsonify(CATALOG)

    @app.get("/api/config")
    def config_resource():
        return jsonify(demo=app.config["DEMO"], term="1st Semester, AY 2026–2027",
                       source_download=(ROOT / "docs" / "DNSC-e-Clearance-Hub-source.zip").is_file(),
                       local_demo=app.config["DEMO"] and not app.config["SECURE_COOKIE"])

    def check_rate(db):
        timestamp = int(time.time())
        address = request.remote_addr or "unknown"
        db.execute("DELETE FROM login_attempts WHERE attempted<?", (timestamp - 60,))
        count = db.execute("SELECT COUNT(*) FROM login_attempts WHERE address=?", (address,)).fetchone()[0]
        if count >= 12:
            raise ApiError(429, "Too many sign-in attempts. Try again in a minute.")
        db.execute("INSERT INTO login_attempts VALUES (?, ?)", (address, timestamp))

    def issue_session(user):
        token = secrets.token_urlsafe(32)
        stamp = int(time.time())
        previous = request.cookies.get(cookie, "")
        with db_session(write=True) as db:
            db.execute("DELETE FROM sessions WHERE expires<=? OR token_hash=?", (stamp, digest(previous)))
            db.execute("INSERT INTO sessions VALUES (?, ?, ?)", (digest(token), user["email"], stamp + SESSION_LIFETIME))
        response = jsonify(user=actor(user))
        response.set_cookie(cookie, token, max_age=SESSION_LIFETIME, **cookie_options)
        return response

    @app.post("/api/login")
    def login():
        payload = body(("email", "password"))
        email = string(payload, "email", 154).lower()
        password = payload["password"]
        if not EMAIL_PATTERN.fullmatch(email) or not isinstance(password, str) or not 1 <= len(password) <= 256:
            raise ApiError(400, "Invalid email or password format.")
        with db_session(write=True) as db:
            check_rate(db)
            user = db.execute(
                """SELECT users.* FROM users LEFT JOIN students ON students.id=users.student_id
                WHERE users.email=? AND (role!='student' OR students.active=1)""", (email,),
            ).fetchone()
        valid = check_password_hash(user["password"] if user else DUMMY_HASH, password)
        if not user or not valid:
            raise ApiError(401, "Email or password is incorrect.")
        return issue_session(user)

    @app.post("/api/demo")
    def demo():
        if not app.config["DEMO"]:
            raise ApiError(404, "Demo accounts are unavailable.")
        account = string(body(("account",)), "account", 20)
        if account not in DEMO_EMAILS:
            raise ApiError(400, "Unknown demo account.")
        with db_session(write=True) as db:
            check_rate(db)
            user = db.execute("SELECT * FROM users WHERE email=?", (DEMO_EMAILS[account],)).fetchone()
        if user is None:
            raise ApiError(503, "Demo accounts have not been initialized.")
        return issue_session(user)

    @app.get("/api/session")
    def session():
        return jsonify(user=actor(g.user) if g.user else None)

    @app.delete("/api/session")
    def logout():
        with db_session(write=True) as db:
            db.execute("DELETE FROM sessions WHERE token_hash=?", (digest(request.cookies.get(cookie, "")),))
        response = Response(status=204)
        response.delete_cookie(cookie, **cookie_options)
        return response

    @app.get("/api/deadline")
    @require("student", "staff", "admin")
    def get_deadline():
        try:
            return jsonify(deadline(app.config["DB"]))
        except IntegrationError as error:
            raise ApiError(503, str(error)) from error

    @app.get("/api/me/clearance")
    @require("student")
    def my_clearance():
        student_id = g.user["student_id"]
        with db_session() as db:
            student = student_record(db, student_id)
            activity = [dict(row) for row in db.execute(
                "SELECT office, action, detail, occurred FROM audit WHERE student_id=? ORDER BY id DESC LIMIT 50", (student_id,)
            )]
            return jsonify(student=student, activity=activity, **clearance(db, student_id))

    @app.post("/api/me/requests")
    @require("student")
    def request_review():
        payload = body(("office",), ("note",))
        office = string(payload, "office", 30)
        note = string(payload, "note", 250, optional=True)
        if office not in OFFICES:
            raise ApiError(400, "Unknown office.")
        student_id = g.user["student_id"]
        with db_session(write=True) as db:
            student_record(db, student_id)
            status = next(row for row in clearance(db, student_id)["offices"] if row["office"] == office)
            if status["status"] == "CLEARED" or status["review_pending"]:
                raise ApiError(409, "An office review is unavailable for this status.")
            cursor = db.execute("INSERT INTO review_requests(student_id, office, note, created) VALUES (?, ?, ?, ?)",
                                (student_id, office, note, now()))
            audit(db, g.user["email"], "REVIEW_REQUESTED", note, student_id, office)
            return jsonify(id=cursor.lastrowid, office=office, status="PENDING"), 201

    @app.get("/api/staff/queue")
    @require("staff")
    def staff_queue():
        office = g.user["office"]
        with db_session() as db:
            queue = []
            for row in db.execute("SELECT id, name, program FROM students WHERE active=1 ORDER BY name"):
                status = next(item for item in clearance(db, row["id"])["offices"] if item["office"] == office)
                note = db.execute("SELECT note FROM review_requests WHERE student_id=? AND office=? AND resolved IS NULL",
                                  (row["id"], office)).fetchone()
                affairs = db.execute("SELECT memberships, unreturned FROM affairs WHERE student_id=?", (row["id"],)).fetchone() if office == "student-affairs" else None
                queue.append({**status, **dict(row), "note": note["note"] if note else None, "affairs": dict(affairs) if affairs else None})
            return jsonify(office=office, name=OFFICES[office], students=queue)

    @app.put("/api/staff/students/<student_id>/decision")
    @require("staff")
    def decision(student_id):
        payload = body(("status", "reason"))
        office = g.user["office"]
        status = string(payload, "status", 7)
        reason = string(payload, "reason", 250)
        if status not in {"CLEARED", "HOLD"}:
            raise ApiError(400, "Status must be CLEARED or HOLD.")
        with db_session(write=True) as db:
            student_record(db, student_id)
            if office == "student-affairs" and status == "CLEARED":
                record = db.execute("SELECT unreturned FROM affairs WHERE student_id=?", (student_id,)).fetchone()
                if record and record["unreturned"]:
                    raise ApiError(409, "Resolve outstanding equipment in the Student Affairs record first.")
            set_status(db, student_id, office, status, reason, g.user["email"], "staff", force_audit=True)
        return jsonify(student_id=student_id, office=office, status=status, reason=reason)

    @app.put("/api/staff/students/<student_id>/affairs")
    @require("staff")
    def affairs(student_id):
        if g.user["office"] != "student-affairs":
            raise ApiError(403, "Only Student Affairs staff may edit this record.")
        payload = body(("memberships", "unreturned"))
        memberships = string(payload, "memberships", 180, optional=True)
        outstanding = payload["unreturned"]
        if type(outstanding) is not int or not 0 <= outstanding <= 99:
            raise ApiError(400, "Unreturned equipment must be a whole number from 0 to 99.")
        status = "HOLD" if outstanding else "CLEARED"
        reason = f"Unreturned equipment: {outstanding}." if outstanding else "No outstanding equipment."
        with db_session(write=True) as db:
            student_record(db, student_id)
            db.execute(
                """INSERT INTO affairs VALUES (?, ?, ?) ON CONFLICT(student_id)
                DO UPDATE SET memberships=excluded.memberships, unreturned=excluded.unreturned""",
                (student_id, memberships, outstanding),
            )
            set_status(db, student_id, "student-affairs", status, reason, g.user["email"], "staff", force_audit=True)
        return jsonify(student_id=student_id, status=status, reason=reason)

    @app.get("/api/admin/overview")
    @require("admin")
    def overview():
        with db_session() as db:
            statuses = [clearance(db, row["id"]) for row in db.execute("SELECT id FROM students WHERE active=1")]
            offices = [{"office": key, "name": name, "holds": sum(student["offices"][index]["status"] == "HOLD" for student in statuses)}
                       for index, (key, name) in enumerate(OFFICES.items())]
            return jsonify(total=len(statuses), cleared=sum(item["overall"] == "CLEARED" for item in statuses),
                           offices=offices, imports=[dict(row) for row in db.execute(
                               "SELECT file_name, accepted, rejected, processed FROM imports ORDER BY rowid DESC LIMIT 12")])

    @app.get("/api/admin/rejects")
    @require("admin")
    def rejects():
        with db_session() as db:
            return jsonify(records=[dict(row) for row in db.execute(
                "SELECT filename, row_number, reason, occurred FROM rejects ORDER BY id DESC LIMIT 100")])

    @app.get("/api/admin/audit")
    @require("admin")
    def audit_log():
        with db_session() as db:
            entries = []
            for row in db.execute("SELECT student_id, office, actor, action, detail, occurred FROM audit ORDER BY id DESC LIMIT 100"):
                entries.append({**dict(row), "student_id": mask(row["student_id"]) if row["student_id"] else None})
            return jsonify(records=entries)

    @app.post("/api/admin/sync")
    @require("admin")
    def sync():
        body(())
        try:
            count = sync_registrar(app.config["DB"])
            results = run_imports(app.config["DROP"], app.config["DB"])
        except IntegrationError as error:
            raise ApiError(502, str(error)) from error
        return jsonify(roster=count, files=results)

    @app.get("/api/reports")
    @require("admin")
    def report():
        format_name = request.args.get("format", "json")
        if format_name not in {"csv", "json", "xml"}:
            raise ApiError(400, "Report format must be csv, json, or xml.")
        with db_session() as db:
            rows = []
            for student in db.execute("SELECT id FROM students WHERE active=1 ORDER BY id"):
                status = clearance(db, student["id"])
                row = {"student_id": mask(student["id"]), "overall": status["overall"]}
                row.update({office["office"].replace("-", "_"): office["status"] for office in status["offices"]})
                rows.append(row)
        fields = ["student_id", "overall", *(key.replace("-", "_") for key in OFFICES)]
        if format_name == "csv":
            output = io.StringIO(newline="")
            writer = csv.DictWriter(output, fieldnames=fields)
            writer.writeheader()
            writer.writerows(rows)
            response = Response("\ufeff" + output.getvalue(), mimetype="text/csv")
        elif format_name == "xml":
            document = Element("clearance_report")
            for row in rows:
                item = SubElement(document, "student")
                for name in fields:
                    SubElement(item, name).text = row[name]
            response = Response(tostring(document, encoding="utf-8", xml_declaration=True), mimetype="application/xml")
        else:
            response = jsonify(records=rows)
        response.headers["Content-Disposition"] = f'attachment; filename="clearance-report.{format_name}"'
        return response

    @app.post("/api/me/slips")
    @require("student")
    def issue_slip():
        body(())
        student_id = g.user["student_id"]
        nonce = secrets.token_urlsafe(12)
        stamp = int(time.time())
        expires = stamp + SLIP_LIFETIME
        with db_session(write=True) as db:
            student_record(db, student_id)
            if clearance(db, student_id)["overall"] != "CLEARED":
                raise ApiError(409, "All offices must be cleared before a slip can be issued.")
            db.execute("DELETE FROM slips WHERE expires<=?", (stamp,))
            db.execute("INSERT INTO slips VALUES (?, ?, ?, ?, ?)", (nonce, student_id, stamp, expires, revision(db, student_id)))
        token = nonce + "." + slip_signature(nonce)
        base = app.config["PUBLIC_URL"] or request.host_url.rstrip("/")
        buffer = io.BytesIO()
        qrcode.make(f"{base}/#verify/{token}").save(buffer, format="PNG")
        qr = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()
        return jsonify(token=token, qr=qr, expires=expires, student_id=mask(student_id)), 201

    @app.post("/api/slips/verify")
    def verify_slip():
        token = string(body(("token",)), "token", 61)
        if not re.fullmatch(r"[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}", token):
            raise ApiError(400, "Enter a valid clearance code.")
        nonce, signature = token.split(".")
        if not hmac.compare_digest(signature, slip_signature(nonce)):
            raise ApiError(404, "Clearance code could not be verified.")
        with db_session() as db:
            slip = db.execute(
                """SELECT slips.*, students.active FROM slips JOIN students ON students.id=slips.student_id WHERE nonce=?""", (nonce,)
            ).fetchone()
            if slip is None:
                raise ApiError(404, "Clearance code could not be verified.")
            if slip["expires"] <= time.time() or not slip["active"] or slip["revision"] != revision(db, slip["student_id"]):
                raise ApiError(410, "Clearance code expired or the student’s clearance changed.")
            return jsonify(valid=True, student_id=mask(slip["student_id"]), issued=slip["issued"], expires=slip["expires"])

    return app

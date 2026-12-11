"""Shared storage, roster lookups and clearance calculations."""
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

OFFICES = {
    "registrar": "Registrar’s Office",
    "library": "College Library",
    "accounting": "Accounting / Cashier",
    "student-affairs": "Student Affairs Office",
}
PENDING_REASON = "Awaiting an office record or staff sign-off."

SCHEMA = """
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS students (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, program TEXT NOT NULL,
    year INTEGER NOT NULL, email TEXT NOT NULL UNIQUE, active INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY, password TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('student','staff','admin')),
    student_id TEXT REFERENCES students(id), office TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES users(email), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_attempts (
    address TEXT NOT NULL, attempted INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS login_attempts_address ON login_attempts(address, attempted);
CREATE TABLE IF NOT EXISTS office_status (
    student_id TEXT NOT NULL REFERENCES students(id), office TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('CLEARED','HOLD')), reason TEXT NOT NULL,
    source TEXT NOT NULL, updated TEXT NOT NULL,
    PRIMARY KEY(student_id, office)
);
CREATE TABLE IF NOT EXISTS review_requests (
    id INTEGER PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id),
    office TEXT NOT NULL, note TEXT NOT NULL, created TEXT NOT NULL, resolved TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS open_request ON review_requests(student_id, office) WHERE resolved IS NULL;
CREATE TABLE IF NOT EXISTS affairs (
    student_id TEXT PRIMARY KEY REFERENCES students(id),
    memberships TEXT NOT NULL, unreturned INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, student_id TEXT REFERENCES students(id), office TEXT,
    actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, occurred TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_student ON audit(student_id, id);
CREATE TABLE IF NOT EXISTS imports (
    nonce TEXT PRIMARY KEY, office TEXT NOT NULL, file_name TEXT NOT NULL,
    digest TEXT NOT NULL, exported TEXT NOT NULL, accepted INTEGER NOT NULL,
    rejected INTEGER NOT NULL, processed TEXT NOT NULL, UNIQUE(office, digest)
);
CREATE TABLE IF NOT EXISTS rejects (
    id INTEGER PRIMARY KEY, filename TEXT NOT NULL, row_number INTEGER,
    reason TEXT NOT NULL, occurred TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS holidays (
    year INTEGER PRIMARY KEY, data TEXT NOT NULL, fetched TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS slips (
    nonce TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(id),
    issued INTEGER NOT NULL, expires INTEGER NOT NULL, revision INTEGER NOT NULL
);
"""

def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")

def database_path():
    return Path(os.environ.get("HUB_DB", "runtime/hub.sqlite3"))

@contextmanager
def connection(path=None, *, write=False):
    path = Path(path or database_path())
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        created = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(created)
    except FileExistsError:
        pass
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    try:
        if write:
            db.execute("BEGIN IMMEDIATE")
        with db:
            yield db
    finally:
        db.close()

def initialize(path=None):
    with connection(path) as db:
        db.executescript(SCHEMA)

def mask(student_id):
    return f"••••-{student_id[-3:]}"

def audit(db, actor, action, detail="", student_id=None, office=None):
    db.execute(
        "INSERT INTO audit(student_id, office, actor, action, detail, occurred) VALUES (?, ?, ?, ?, ?, ?)",
        (student_id, office, actor, action, detail, now()),
    )

def set_status(db, student_id, office, status, reason, actor, source, *, force_audit=False):
    prior = db.execute(
        "SELECT status, reason, source FROM office_status WHERE student_id=? AND office=?",
        (student_id, office),
    ).fetchone()
    if prior and tuple(prior) == (status, reason, source) and not force_audit:
        return
    db.execute(
        """INSERT INTO office_status VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(student_id, office) DO UPDATE SET
        status=excluded.status, reason=excluded.reason, source=excluded.source, updated=excluded.updated""",
        (student_id, office, status, reason, source, now()),
    )
    db.execute(
        "UPDATE review_requests SET resolved=? WHERE student_id=? AND office=? AND resolved IS NULL",
        (now(), student_id, office),
    )
    audit(db, actor, status, reason, student_id, office)

def office_rows(db, student_id):
    statuses = {row["office"]: dict(row) for row in db.execute(
        "SELECT office, status, reason, source, updated FROM office_status WHERE student_id=?", (student_id,)
    )}
    requests = {row["office"] for row in db.execute(
        "SELECT office FROM review_requests WHERE student_id=? AND resolved IS NULL", (student_id,)
    )}
    return [
        {
            **statuses.get(office, {"office": office, "status": "HOLD", "reason": PENDING_REASON, "source": None, "updated": None}),
            "name": name,
            "review_pending": office in requests,
        }
        for office, name in OFFICES.items()
    ]

def clearance(db, student_id):
    offices = office_rows(db, student_id)
    overall = "CLEARED" if all(office["status"] == "CLEARED" for office in offices) else "HOLD"
    return {"overall": overall, "offices": offices}

def revision(db, student_id):
    return db.execute("SELECT COALESCE(MAX(id), 0) FROM audit WHERE student_id=? AND action IN ('CLEARED', 'HOLD', 'INACTIVE')", (student_id,)).fetchone()[0]

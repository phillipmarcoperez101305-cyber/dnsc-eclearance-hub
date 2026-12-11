"""Shortcuts and seeded Student Affairs data for the synthetic starter kit."""
import os
from tempfile import NamedTemporaryFile
from pathlib import Path
from shutil import copy2

from werkzeug.security import check_password_hash, generate_password_hash

from .store import connection, set_status

DEMO_STUDENT = "2023-59928"
CLEARED_STUDENT = "2023-75691"
DEMO_EMAILS = {
    "student": "student@example.test", "cleared": "cleared@example.test",
    "staff": "affairs@example.test", "admin": "registrar@example.test",
    "library": "library@example.test", "accounting": "cashier@example.test",
    "registrar": "records@example.test",
}
FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"

def stage_starter_exports(drop):
    drop = Path(drop)
    drop.mkdir(parents=True, exist_ok=True)
    for fixture in (FIXTURES / "drop_folder").iterdir():
        copy2(fixture, drop / fixture.name)

def seed_accounts(path=None):
    password = os.environ["HUB_DEMO_PASSWORD"]
    with connection(path, write=True) as db:
        for account, email in DEMO_EMAILS.items():
            role = "student" if account in {"student", "cleared"} else "admin" if account == "admin" else "staff"
            student_id = {"student": DEMO_STUDENT, "cleared": CLEARED_STUDENT}.get(account)
            office = "student-affairs" if account == "staff" else account if role == "staff" else None
            if not db.execute("SELECT 1 FROM users WHERE email=?", (email,)).fetchone():
                db.execute("INSERT INTO users VALUES (?, ?, ?, ?, ?)",
                           (email, generate_password_hash(password, method="pbkdf2:sha256:600000"), role, student_id, office))
        if not db.execute("SELECT 1 FROM affairs WHERE student_id=?", (CLEARED_STUDENT,)).fetchone():
            db.execute("INSERT INTO affairs VALUES (?, ?, ?)", (CLEARED_STUDENT, "IT Student Society", 0))
            set_status(db, CLEARED_STUDENT, "student-affairs", "CLEARED", "No outstanding equipment.", DEMO_EMAILS["staff"], "staff")

DEMO_ACCOUNT_LABELS = {
    "student": "Student with clearance holds",
    "cleared": "Cleared student (QR slip demo)",
    "staff": "Student Affairs staff",
    "admin": "Registrar administrator (reports and audit)",
    "library": "Library staff",
    "accounting": "Accounting / Cashier staff",
    "registrar": "Registrar office staff",
}

def write_local_demo_logins(destination, public_url, path=None):
    """Write installation-specific credentials outside the web server's static paths."""
    if os.environ.get("HUB_DEMO") != "1":
        raise RuntimeError("The login sheet is only available for the synthetic demo.")
    password = os.environ["HUB_DEMO_PASSWORD"]
    lines = [
        "DNSC e-Clearance Hub | Local demo accounts", "",
        f"Portal: {public_url}", "",
        "These accounts use synthetic course data. Keep this file on your computer.",
        "Enter one email address and the shared local demo password below.", "",
        f"Password for these accounts: {password}", "",
    ]
    with connection(path) as db:
        for account, email in DEMO_EMAILS.items():
            record = db.execute("SELECT password FROM users WHERE email=?", (email,)).fetchone()
            if not record or not check_password_hash(record["password"], password):
                raise RuntimeError(f"The stored demo password differs for {email}. Demo shortcuts are still available.")
            lines += [DEMO_ACCOUNT_LABELS[account], f"  Email: {email}"]
    destination = Path(destination)
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with NamedTemporaryFile("w", encoding="utf-8", dir=destination.parent, delete=False) as file:
        temporary = Path(file.name)
        file.write("\n".join(lines) + "\n")
    try:
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)
    return destination

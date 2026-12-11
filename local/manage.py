"""Local entry points for the Hub, mock Registrar and import schedule."""
import argparse
import os
import secrets
import subprocess
import sys
import time
from datetime import datetime
from getpass import getpass
from pathlib import Path

from werkzeug.security import generate_password_hash

from backend.automation import daily, run_imports
from backend.demo import FIXTURES, seed_accounts, stage_starter_exports
from backend.integrations import EMAIL_PATTERN, MANILA, sync_registrar
from backend.store import OFFICES, connection, initialize

def load_env():
    env = Path(".env")
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if line.strip() and not line.lstrip().startswith("#"):
                name, value = line.split("=", 1)
                os.environ.setdefault(name.strip(), value.strip())

def configure_demo(public_url, local_http):
    values = {
        "HUB_DEMO": "1", "HUB_DB": "runtime/demo.sqlite3", "HUB_DROP": "runtime/drop_folder",
        "HUB_DEMO_PASSWORD": secrets.token_urlsafe(24), "HUB_SLIP_KEY": secrets.token_urlsafe(32),
        "HUB_IMPORT_KEY": secrets.token_urlsafe(32), "REGISTRAR_KEY": secrets.token_urlsafe(32),
        "HUB_COOKIE_SECURE": "0" if local_http else "1", "HUB_PUBLIC_URL": public_url,
    }
    fd = os.open(".env", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        for key, value in values.items():
            handle.write(f"{key}={value}\n")

def provision(args):
    if not EMAIL_PATTERN.fullmatch(args.email):
        raise SystemExit("Use a valid, lowercase email address.")
    if (args.role == "staff") != bool(args.office) or (args.role == "student") != bool(args.student_id):
        raise SystemExit("Staff need an office and students need a Registrar student ID.")
    password = getpass("Password (12–256 characters): ")
    if not 12 <= len(password) <= 256 or password != getpass("Confirm password: "):
        raise SystemExit("Passwords must be 12–256 characters and match.")
    initialize()
    with connection(write=True) as db:
        if args.student_id and not db.execute("SELECT 1 FROM students WHERE id=? AND active=1", (args.student_id,)).fetchone():
            raise SystemExit("The student must exist in the active Registrar roster.")
        db.execute("INSERT INTO users VALUES (?, ?, ?, ?, ?)",
                   (args.email, generate_password_hash(password, method="pbkdf2:sha256:600000"), args.role, args.student_id, args.office))

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    demo_config = commands.add_parser("configure-demo")
    demo_config.add_argument("--public-url", default="")
    demo_config.add_argument("--local-http", action="store_true")
    serve = commands.add_parser("serve")
    serve.add_argument("--host", default="0.0.0.0")
    serve.add_argument("--port", type=int, default=3000)
    mock = commands.add_parser("mock")
    mock.add_argument("--port", type=int, default=3101)
    account = commands.add_parser("create-user")
    account.add_argument("email")
    account.add_argument("role", choices=["student", "staff", "admin"])
    account.add_argument("--office", choices=OFFICES)
    account.add_argument("--student-id")
    for name in ("seed-demo", "imports", "daily", "schedule"):
        commands.add_parser(name)
    args = parser.parse_args()
    if args.command == "configure-demo":
        configure_demo(args.public_url, args.local_http)
        return
    load_env()
    drop = Path(os.environ.get("HUB_DROP", "runtime/drop_folder"))
    if args.command == "mock":
        os.environ["PORT"] = str(args.port)
        os.environ["REGISTRAR_API_KEY"] = os.environ["REGISTRAR_KEY"]
        script = FIXTURES / "registrar" / "registrar_mock_api.py"
        if os.name == "nt":
            raise SystemExit(subprocess.call([sys.executable, str(script)]))
        os.execv(sys.executable, [sys.executable, str(script)])
    elif args.command == "serve":
        from waitress import serve as run
        from backend.app import create_app
        run(create_app(), host=args.host, port=args.port, threads=8)
    elif args.command == "seed-demo":
        if os.environ.get("HUB_DEMO") != "1":
            raise SystemExit("Demo initialization requires an explicitly configured demo environment.")
        initialize()
        count = sync_registrar()
        seed_accounts()
        with connection() as db:
            seeded = db.execute("SELECT 1 FROM imports LIMIT 1").fetchone()
        if not seeded:
            stage_starter_exports(drop)
            print(run_imports(drop), flush=True)
        print(f"Demo ready with {count} synthetic Registrar records.", flush=True)
    elif args.command == "create-user":
        provision(args)
    else:
        initialize()
        if args.command == "imports":
            print(run_imports(drop), flush=True)
        elif args.command == "daily":
            print(daily(drop), flush=True)
        elif args.command == "schedule":
            while True:
                clock = datetime.now(MANILA)
                report = drop.parent / "reports" / f"holds-{clock.date().isoformat()}.csv"
                if clock.hour >= 6 and not report.exists():
                    print(daily(drop), flush=True)
                time.sleep(60)

if __name__ == "__main__":
    main()

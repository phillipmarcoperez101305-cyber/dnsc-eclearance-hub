"""Scheduled office imports, archival and daily HOLD counts."""
import csv
import json
import logging
import shutil
from datetime import datetime
from pathlib import Path
from uuid import uuid4

from filelock import FileLock

from .integrations import MANILA, IntegrationError, deadline, import_file, sync_registrar
from .store import OFFICES, audit, connection, now, office_rows

def run_imports(drop, path=None):
    drop = Path(drop)
    drop.mkdir(mode=0o700, parents=True, exist_ok=True)
    logs = drop.parent / "logs"
    logs.mkdir(mode=0o700, exist_ok=True)
    results = []
    with FileLock(drop.parent / "imports.lock"):
        for file in sorted(drop.iterdir()):
            if file.suffix not in {".xml", ".csv"} or not file.is_file() or file.is_symlink():
                continue
            manifest = file.with_name(file.name + ".manifest.json")
            if not manifest.is_file() or manifest.is_symlink():
                continue
            try:
                accepted, rejected = import_file(file, manifest, path)
            except (IntegrationError, OSError) as error:
                reason = str(error) if isinstance(error, IntegrationError) else "Failed to read the office export."
                result = {"file": file.name, "status": "rejected", "reason": reason}
                target = drop.parent / "quarantine"
                with connection(path, write=True) as db:
                    db.execute("INSERT INTO rejects(filename, row_number, reason, occurred) VALUES (?, NULL, ?, ?)",
                               (file.name, reason, now()))
                    audit(db, "import-script", "IMPORT_REJECTED", reason)
            else:
                target = drop.parent / "archive"
                result = {"file": file.name, "status": "processed", "accepted": accepted, "rejected": rejected}
            archive = target / uuid4().hex
            archive.mkdir(mode=0o700, parents=True)
            shutil.move(file, archive / file.name)
            shutil.move(manifest, archive / manifest.name)
            results.append(result)
        with (logs / "imports.jsonl").open("a", encoding="utf-8") as handle:
            for result in results or [{"status": "no files ready"}]:
                handle.write(json.dumps({"occurred": now(), **result}) + "\n")
    return results

def daily(drop, path=None):
    drop = Path(drop)
    day = datetime.now(MANILA).date().isoformat()
    errors = {}
    try:
        sync_registrar(path)
    except (IntegrationError, OSError) as error:
        errors["registrar"] = str(error)
    imports = run_imports(drop, path) if "registrar" not in errors else []
    try:
        deadline(path)
    except IntegrationError as error:
        errors["holidays"] = str(error)
    summary = {office: 0 for office in OFFICES}
    with connection(path) as db:
        for student in db.execute("SELECT id FROM students WHERE active=1"):
            for row in office_rows(db, student["id"]):
                summary[row["office"]] += row["status"] == "HOLD"
    reports = drop.parent / "reports"
    reports.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (reports / f"holds-{day}.tmp").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["date", "office", "students_on_hold"])
        writer.writerows((day, OFFICES[office], count) for office, count in summary.items())
    (reports / f"holds-{day}.tmp").replace(reports / f"holds-{day}.csv")
    with (reports / "daily.jsonl").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps({"occurred": now(), "errors": errors, "imports": imports, "holds": summary}) + "\n")
    if errors:
        logging.warning("Daily job reported: %s", errors)
    return {"errors": errors, "imports": imports, "holds": summary}

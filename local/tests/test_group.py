"""R17: isolated tests against the actual starter kit and application."""
import json
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree

from backend.app import create_app
from backend.automation import daily, run_imports
from backend.demo import CLEARED_STUDENT, DEMO_EMAILS, DEMO_STUDENT, FIXTURES, seed_accounts, stage_starter_exports
from backend.integrations import (
    IntegrationError, UpstreamError, deadline, import_file, money,
    strict_json, sync_registrar, xml_records,
)
from backend.store import connection, initialize
from manage import load_env

load_env()
DATA = json.loads((FIXTURES / "registrar" / "registrar_students.json").read_text())["students"]

def mock_roster(url, headers):
    if not headers["X-API-Key"]:
        raise AssertionError("Missing upstream API key")
    page = int(parse_qs(urlsplit(url).query)["page"][0])
    size = 20
    return {"page": page, "size": size, "total": len(DATA), "data": DATA[(page - 1)*size:page*size], "has_next": page * size < len(DATA)}

def mock_holidays(url):
    assert url.endswith("/2026/PH")
    return [{"date": "2026-12-08", "countryCode": "PH", "global": True}]

class GroupTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not os.environ.get("HUB_STARTER_IMPORT_KEY"):
            raise RuntimeError("Set HUB_STARTER_IMPORT_KEY to the course fixture verification key.")
        cls.suite = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.suite.cleanup)
        cls.baseline = Path(cls.suite.name) / "baseline.sqlite3"
        cls.env = patch.dict(os.environ, {
            "HUB_DEMO": "1", "HUB_DEMO_PASSWORD": "integration-test-password",
            "REGISTRAR_KEY": "x" * 32, "HUB_IMPORT_KEY": "y" * 32, "HUB_SLIP_KEY": "z" * 32,
        })
        cls.env.start()
        cls.addClassCleanup(cls.env.stop)
        initialize(cls.baseline)
        sync_registrar(cls.baseline, get=mock_roster)
        seed_accounts(cls.baseline)

    def setUp(self):
        self.case = tempfile.TemporaryDirectory(dir=self.suite.name)
        self.addCleanup(self.case.cleanup)
        self.root = Path(self.case.name)
        self.path = self.root / "test.sqlite3"
        drop = self.root / "drop_folder"
        with sqlite3.connect(self.baseline) as baseline, sqlite3.connect(self.path) as db:
            baseline.backup(db)
        self.app = create_app({"TESTING": True, "DB": self.path, "DROP": drop, "DEMO": True,
                               "PUBLIC_URL": "https://hub.example", "SECURE_COOKIE": True, "PREVIEW_COOKIE": False})
        self.client = self.app.test_client()

    def authenticate(self, role):
        response = self.client.post("/api/demo", json={"account": role})
        self.assertEqual(response.status_code, 200, response.get_json())
        return response

    def load_exports(self):
        drop = self.root / "drop_folder"
        stage_starter_exports(drop)
        return run_imports(drop, self.path)

    def tamper_pair(self):
        source = FIXTURES / "tamper_tests"
        file = next(source.glob("*.csv"))
        return file, file.with_name(file.name + ".manifest.json")

    def test_01_roster_pagination_and_loa(self):
        with connection(self.path) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM students").fetchone()[0], 40)
            self.assertEqual(db.execute("SELECT count(*) FROM students WHERE active=0").fetchone()[0], 1)

    def test_02_registrar_503_retry(self):
        attempts = []
        def flaky(url, headers):
            attempts.append(url)
            if len(attempts) == 1:
                raise UpstreamError(503, "0")
            return mock_roster(url, headers)
        self.assertEqual(sync_registrar(self.path, get=flaky), 40)
        self.assertEqual(len(attempts), 3)

    def test_03_registrar_401_keeps_roster(self):
        def denied(*_):
            raise UpstreamError(401, "0")
        with self.assertRaisesRegex(IntegrationError, "401"):
            sync_registrar(self.path, get=denied)
        with connection(self.path) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM students").fetchone()[0], 40)

    def test_04_bad_registrar_body(self):
        with self.assertRaisesRegex(IntegrationError, "roster schema"):
            sync_registrar(self.path, get=lambda *_: {"wrong": []})

    def test_05_deadline_skips_holiday_and_weekend(self):
        result = deadline(self.path, start=date(2026, 12, 7), days=10, get=mock_holidays)
        self.assertEqual(result["date"], "2026-12-22")

    def test_06_holiday_failure_without_cache(self):
        with self.assertRaisesRegex(IntegrationError, "No deadline"):
            deadline(self.path, start=date(2026, 12, 7), get=lambda _: {})

    def test_07_stale_holiday_cache_flag(self):
        with connection(self.path, write=True) as db:
            db.execute("INSERT INTO holidays VALUES (?, ?, ?)", (2026, json.dumps(["2026-12-08"]), (date.today() - timedelta(days=15)).isoformat()))
        result = deadline(self.path, start=date(2026, 12, 7), days=10, get=lambda _: {})
        self.assertTrue(result["cached_fallback"])
        self.assertEqual(result["date"], "2026-12-22")

    def test_08_signed_actual_import_counts_and_archive(self):
        results = self.load_exports()
        self.assertEqual([(row["accepted"], row["rejected"]) for row in results], [(38, 4), (23, 6)])
        self.assertEqual(len(list((self.root / "archive").glob("*/*"))), 4)
        self.assertEqual(len(list((self.root / "drop_folder").iterdir())), 0)

    def test_09_signed_file_tampering_quarantined_before_import(self):
        drop = self.root / "drop_folder"
        drop.mkdir()
        file, manifest = self.tamper_pair()
        shutil.copy2(file, drop / file.name)
        shutil.copy2(manifest, drop / manifest.name)
        result = run_imports(drop, self.path)[0]
        self.assertIn("digest", result["reason"])
        self.assertEqual(len(list((self.root / "quarantine").glob("*/*"))), 2)
        with connection(self.path) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM imports").fetchone()[0], 0)

    def test_10_replay_rejected(self):
        file = next((FIXTURES / "drop_folder").glob("*.xml"))
        manifest = file.with_name(file.name + ".manifest.json")
        import_file(file, manifest, self.path)
        with self.assertRaisesRegex(IntegrationError, "Replayed"):
            import_file(file, manifest, self.path)

    def test_11_invalid_manifest_signature(self):
        file = next((FIXTURES / "drop_folder").glob("*.xml"))
        data = json.loads(file.with_name(file.name + ".manifest.json").read_text())
        data["signature"] = "0" * 64
        bad = self.root / "bad.json"
        bad.write_text(json.dumps(data))
        with self.assertRaisesRegex(IntegrationError, "signature"):
            import_file(file, bad, self.path)

    def test_12_xml_entity_blocked(self):
        from defusedxml.common import DefusedXmlException
        data = b'<!DOCTYPE x [<!ENTITY a "x">]><borrowers>&a;</borrowers>'
        with self.assertRaises(DefusedXmlException):
            list(xml_records(data, "2026-11-20"))

    def test_13_csv_grouped_amount_and_bad_amount(self):
        self.assertEqual(str(money("10,450.50")), "10450.50")
        for bad in ("1,50", "-12.50", "NaN", "1e2"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                money(bad)

    def test_14_library_duplicate_and_bad_date_reasons(self):
        self.load_exports()
        with connection(self.path) as db:
            reasons = " ".join(row["reason"] for row in db.execute("SELECT reason FROM rejects WHERE filename LIKE 'library%'"))
        for match in ("Duplicate student ID", "Unknown Library program", "Invalid Library borrowing date", "nonnegative Library fine"):
            self.assertIn(match, reasons)

    def test_15_unknown_student_and_empty_payment_date(self):
        self.load_exports()
        with connection(self.path) as db:
            reasons = " ".join(row["reason"] for row in db.execute("SELECT reason FROM rejects WHERE filename LIKE 'accounting%'"))
        self.assertIn("absent from the active Registrar roster", reasons)
        self.assertNotIn("Missing last payment date", reasons)

    def test_16_daily_summary_generated(self):
        with patch("backend.automation.sync_registrar", return_value=40), patch("backend.automation.deadline", return_value={}):
            output = daily(self.root / "drop_folder", self.path)
        self.assertEqual(len(output["holds"]), 4)
        self.assertEqual(len(list((self.root / "reports").glob("holds-*.csv"))), 1)

    def test_17_password_login_and_secure_cookie(self):
        response = self.client.post("/api/login", json={"email": DEMO_EMAILS["student"], "password": "integration-test-password"})
        self.assertEqual(response.status_code, 200)
        for attribute in ("HttpOnly", "Secure", "SameSite=Strict"):
            self.assertIn(attribute, response.headers["Set-Cookie"])
        with connection(self.path) as db:
            password = db.execute("SELECT password FROM users WHERE email=?", (DEMO_EMAILS["student"],)).fetchone()[0]
        self.assertTrue(password.startswith("pbkdf2:sha256:600000$"))
        self.assertNotIn("integration-test-password", password)

    def test_18_wrong_password(self):
        response = self.client.post("/api/login", json={"email": DEMO_EMAILS["student"], "password": "wrong"})
        self.assertEqual(response.status_code, 401)

    def test_19_student_cannot_read_other_roles(self):
        self.authenticate("student")
        for endpoint in ("/api/admin/overview", "/api/reports", "/api/staff/queue"):
            with self.subTest(endpoint=endpoint):
                self.assertEqual(self.client.get(endpoint).status_code, 403)

    def test_20_unauthenticated_clearance(self):
        self.assertEqual(self.client.get("/api/me/clearance").status_code, 401)

    def test_21_sql_injection_rejected(self):
        response = self.client.post("/api/login", json={"email": "' OR 1=1 --", "password": "anything"})
        self.assertEqual(response.status_code, 400)
        self.authenticate("staff")
        response = self.client.put("/api/staff/students/2023-59928%27/decision", json={"status": "CLEARED", "reason": "test"})
        self.assertEqual(response.status_code, 400)

    def test_22_body_and_query_allow_lists(self):
        self.authenticate("admin")
        self.assertEqual(self.client.get("/api/reports?format=csv&format=xml").status_code, 400)
        self.assertEqual(self.client.post("/api/admin/sync", json={"office": "accounting"}).status_code, 400)
        with self.assertRaises(ValueError):
            strict_json('{"office":"library","office":"registrar"}')

    def test_23_cross_origin_rejected(self):
        response = self.client.post("/api/demo", json={"account": "admin"}, headers={"Origin": "https://other.example"})
        self.assertEqual(response.status_code, 403)

    def test_24_review_request_duplicate_and_staff_sees_it(self):
        self.authenticate("student")
        response = self.client.post("/api/me/requests", json={"office": "student-affairs", "note": "Review equipment return"})
        self.assertEqual(response.status_code, 201)
        self.assertEqual(self.client.post("/api/me/requests", json={"office": "student-affairs"}).status_code, 409)
        self.authenticate("staff")
        queue = self.client.get("/api/staff/queue").get_json()["students"]
        student = next(row for row in queue if row["id"] == DEMO_STUDENT)
        self.assertEqual(student["name"], "Rhea B. Morales")
        self.assertTrue(student["review_pending"])
        self.assertEqual(student["note"], "Review equipment return")

    def test_25_staff_scope_and_affairs_audit(self):
        self.authenticate("library")
        endpoint = f"/api/staff/students/{DEMO_STUDENT}/affairs"
        self.assertEqual(self.client.put(endpoint, json={"memberships": "", "unreturned": 1}).status_code, 403)
        self.authenticate("staff")
        self.assertEqual(self.client.put(endpoint, json={"memberships": "Science Club", "unreturned": 1}).get_json()["status"], "HOLD")
        self.authenticate("admin")
        records = self.client.get("/api/admin/audit").get_json()["records"]
        self.assertTrue(any(row["actor"] == DEMO_EMAILS["staff"] and row["action"] == "HOLD" for row in records))

    def test_26_three_report_formats_mask_identifiers(self):
        self.authenticate("admin")
        for format in ("json", "csv", "xml"):
            with self.subTest(format=format):
                response = self.client.get(f"/api/reports?format={format}")
                self.assertEqual(response.status_code, 200)
                self.assertNotIn(DEMO_STUDENT, response.get_data(as_text=True))
                self.assertIn("59928"[-3:], response.get_data(as_text=True))
                if format == "xml":
                    self.assertEqual(ElementTree.fromstring(response.data).tag, "clearance_report")

    def valid_slip(self):
        self.load_exports()
        self.authenticate("cleared")
        response = self.client.post("/api/me/slips", json={})
        self.assertEqual(response.status_code, 201, response.get_json())
        self.assertTrue(response.get_json()["qr"].startswith("data:image/png;base64,"))
        return response.get_json()["token"]

    def test_27_valid_signed_slip_and_changed_signature(self):
        token = self.valid_slip()
        self.assertEqual(self.client.post("/api/slips/verify", json={"token": token}).status_code, 200)
        changed = token[:-1] + ("a" if token[-1] != "a" else "b")
        self.assertEqual(self.client.post("/api/slips/verify", json={"token": changed}).status_code, 404)

    def test_28_expired_slip(self):
        token = self.valid_slip()
        with connection(self.path, write=True) as db:
            db.execute("UPDATE slips SET expires=?", (int(time.time()) - 1,))
        self.assertEqual(self.client.post("/api/slips/verify", json={"token": token}).status_code, 410)

    def test_29_hold_revokes_previously_valid_slip(self):
        token = self.valid_slip()
        self.authenticate("staff")
        response = self.client.put(f"/api/staff/students/{CLEARED_STUDENT}/decision", json={"status": "HOLD", "reason": "New equipment hold"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.client.post("/api/slips/verify", json={"token": token}).status_code, 410)

    def test_30_student_on_hold_cannot_issue_slip(self):
        self.authenticate("student")
        self.assertEqual(self.client.post("/api/me/slips", json={}).status_code, 409)

    def test_31_expired_session(self):
        self.authenticate("admin")
        with connection(self.path, write=True) as db:
            db.execute("UPDATE sessions SET expires=?", (int(time.time()) - 1,))
        self.assertEqual(self.client.get("/api/admin/overview").status_code, 401)

    def test_32_demo_shortcuts_disabled_outside_demo(self):
        self.app.config["DEMO"] = False
        self.assertEqual(self.client.post("/api/demo", json={"account": "admin"}).status_code, 404)

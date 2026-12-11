# DNSC e-Clearance Hub

IT312 Track A group implementation. The Hub consumes the official synthetic Registrar starter API, validates signed Library XML and Accounting CSV drops, and joins both to the Registrar student ID. Student Affairs records and staff decisions enter through the Hub API. The client has a student dashboard, office review queues, and Registrar reporting.

## Run locally

**Windows:** Install Python 3.11 or later from [python.org](https://www.python.org/downloads/windows/), extract the ZIP, and double-click `Run-DNSC-Hub.bat` inside the project folder. The launcher creates a virtual environment, installs dependencies, and starts the mock Registrar, the Hub and the daily scheduler.

On the first run, paste the **value** after `STARTER_HMAC_KEY=` in the original IT312 starter-kit README when prompted. The launcher checks the value against a signed fixture and saves it in the local `.env`. Input is hidden. Use the course demo key for the synthetic fixtures only. The application creates independent random application keys.

Open **http://localhost:3000/** and choose **Student**, **Office staff** or **Registrar** under **Explore with sample data**. Keep the command window open while you use the Hub. Press **Ctrl+C** there to stop all services. The next launch reuses the local SQLite database and your saved demo key.

The launcher writes **DNSC-Demo-Logins.txt** beside the batch file. Open it in Notepad for all seven demo emails and the password generated for this installation. For a normal sign-in, copy the email and password into the Hub sign-in form. Keep the generated file on your computer and out of version control.

**macOS/Linux:** Open a terminal in the extracted project folder and run:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python run_local.py
```

**Windows PowerShell:** Run `.\Run-DNSC-Hub.bat` from the extracted project folder. If 3000 or 3101 is in use, choose other ports, for example `.\Run-DNSC-Hub.bat --port 3200 --mock-port 3201`. The launcher prints the browser URL. Startup service logs are in `runtime/launcher/`.

The initial dependency install and the live Nager.Date deadline lookup require internet access. The mock Registrar and the database run on the same computer. An unavailable holiday API can affect the deadline display while the other demo workflows remain available.

### Run each service manually

1. Run `manage.py configure-demo --local-http` with the project's virtual-environment Python. Put the original course fixture key in the new `.env` as `HUB_STARTER_IMPORT_KEY`.
2. Start `manage.py mock` in one terminal. It listens on loopback port 3101.
3. Run `manage.py seed-demo` once, then run `manage.py serve --host 127.0.0.1` and open `http://localhost:3000/`.
4. Optionally run `manage.py daily` for an immediate report or `manage.py schedule` for the daily run at or after 06:00 Philippine time.

For hosted deployment, pass an HTTPS `--public-url` to `configure-demo`, leave HTTPS-only cookies enabled, and use a TLS proxy. Enable `HUB_PREVIEW_COOKIE=1` only for an embedded HTTPS preview. The local launcher binds to loopback and does not require the hosted Cloud preview.

### Demo flow

- **Student:** open a hold, request review, and check Activity. Student Affairs can see and resolve the request.
- **Office staff:** filter the queue by In review, open the matching student, edit the Student Affairs record, or save a signed-off decision with a reason.
- **Registrar:** view HOLD counts, download masked CSV/JSON/XML reports, inspect import rejects, and confirm who made each decision in the audit trail.
- **Cleared student:** use Get clearance slip. Scan the QR or copy its code into Verify a clearance slip. Verification returns a masked student ID.
- **Tampering:** copy both files from `fixtures/tamper_tests/` into the drop folder, then run `manage.py imports`. The worker quarantines the pair with a digest error. The good CSV is the CRLF file in `fixtures/drop_folder/`. Keep the supplied bytes intact so its signed digest remains valid.

## Operations and tests

- Install dependencies from `requirements.txt`. Run `.venv/bin/python -m unittest discover -s tests -v`. Tests use temporary databases and the official fixture key from your local environment. Their authentication keys are isolated test values.
- Send office exports and companion `<filename>.manifest.json` files to `HUB_DROP`. Finish writing both in a staging directory before moving them into the drop folder. The worker leaves incomplete pairs in place, moves accepted pairs to `archive/`, and moves rejected pairs to `quarantine/`. It adds timestamped logs under `logs/` and aggregate daily reports under `reports/`.
- Live deployment uses `.env.example` as a configuration reference. Disable demo mode and its starter trust key. Configure an HTTPS reverse proxy and a canonical public origin, use independent strong keys drawn from an approved secret store, and restrict runtime and backup access to the service account. SQLite uses owner-only files on a new deployment. Use encrypted storage for real institutional data. Only synthetic data was used here.
- Provision users with `manage.py create-user` after synchronizing the roster. Use `--office` for staff and `--student-id` for students. The Registrar admin role owns reporting and source sync, while Registrar staff own office decisions.
- Configure `HUB_TERM_START`, `HUB_WORKING_DAYS`, and `HUB_ACCOUNTING_TERM` together. The implementation covers one configured semester. The deadline calculation counts working days after the configured start.

See [Technical documentation](docs/technical.md) for the design, API, mapping, test evidence, and evaluation sections. The course team still needs to complete the 30-person evaluation, document actual member contributions, and present the Week 18 demo.

## DNSC references

The Hub uses the institution’s [published seal](https://dnsc.edu.ph/wp-content/uploads/2024/11/cropped-dnsc-logo-new.png), a [main gate photograph](https://dnsc.edu.ph/wp-content/uploads/2026/02/gate2.jpg) from the [facilities page](https://dnsc.edu.ph/facilities/), and a searchable catalog based on the [DNSC Program Offerings page](https://dnsc.edu.ph/program-offerings/). The catalog is a snapshot and does not imply that applications are open. Imported students keep the program stated by the official course starter roster.

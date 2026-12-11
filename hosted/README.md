# DNSC e-Clearance Hub | IT312 course deployment

The hosted portal uses a Cloudflare Worker and Sites D1. Individual accounts share a single course clearance roster and workflow. Starter records are synthetic and were initialized from the supplied IT312 fixtures. No local database, actual school records or development credentials are included.

## First use

Open the Hub and select **Set up the Registrar account**. The hosted first-run flow requires the Sites owner to authenticate, then lets the owner create the first password-protected Registrar administrator. From **Accounts**, create student accounts linked to active IDs and staff accounts scoped to their office. **Download login sheet** creates missing course accounts and saves their sign-in details in `DNSC-Hub-Logins.txt`. The sheet lists preexisting emails and roles. Use the password already set for each of those accounts. Share initial passwords privately. Public visitors can see the sign-in form, program catalog and clearance-slip verification.

Registrar administrators can upload signed Library XML and Accounting CSV pairs through **Import office files**. Uploaded files enter the hosted drop queue, are verified and either archived or quarantined, with row rejection reasons recorded for the Registrar. Reports mask IDs and export CSV, JSON and XML. Office actions update the shared clearance immediately, record the acting account, and invalidate prior slips if clearance changes.

## Configuration

Declare D1 as `DB` and configure the following through the hosting provider's secret settings:

- `HUB_OWNER_EMAIL`: authorized Sites owner for first-run Registrar setup.
- `HUB_SLIP_KEY`: independent random signing key for QR clearance slips.
- `HUB_IMPORT_KEY`: independent random signing key shared securely with approved file producers. The exact bundled starter fixtures are recognized by their published manifest and digest.
- `HUB_REGISTRAR_URL` and `HUB_REGISTRAR_KEY`: optional HTTPS roster service using the supplied mock Registrar contract. The hosted deployment starts from the course snapshot until this upstream is configured.
- `HUB_ACCOUNTING_TERM`: optional exact term label for new Accounting records. The default matches the starter CSV.

The local Flask edition remains the course's Python/SQLite implementation. It includes the separate HTTP mock Registrar, filesystem drop folder and daily automation. The hosted Worker processes uploaded pairs immediately. It has no separately scheduled daily import or HOLD summary at this URL.

Build and test with `npm ci`, `npm run build` and `npm test`. Tests use the Worker bundle with isolated Miniflare D1. The deployment archive contains the Sites manifest, bundled Worker and versioned SQL migrations.

## GitHub Pages frontend

Run `node build-pages.mjs <https-api-origin>` to produce the static frontend in `dist/pages/`. Publish the contents to GitHub Pages and configure the API Worker with `HUB_PAGES_ORIGIN` set to that GitHub Pages origin. GitHub Pages hosts the interface. The existing Worker and D1 continue to own the account sessions, clearance records, imports, and QR checks.

When the GitHub Pages verification URL is configured, the backend root redirects public visits to Pages. First-time owner setup runs on the backend’s `/owner` route. For sign-in from GitHub Pages, the Worker limits credentialed requests to the configured origin and issues a partitioned session cookie. Set `HUB_PUBLIC_VERIFY_URL` to the full GitHub Pages address, including the repository path, to direct new QR slips to GitHub Pages.

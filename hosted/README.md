# DNSC e-Clearance Hub public coursework demo

This deployment uses a Cloudflare Worker and a Sites D1 binding. It uses the same DNSC interface and published program catalog as the local Flask project. The bundled initial clearance snapshot was generated from a fresh synthetic Registrar roster and the signed IT312 Library and Accounting exports using the local project's importer. No runtime database, student information from a real registry, or local credentials are included.

The public demo lets each browser open synthetic student, staff and Registrar accounts and keep its own clearance requests and decisions as it switches roles. QR slips are signed with a hosted secret and can be checked from a second browser until expiry or an office decision changes. The public deployment shows the starter import results. Direct office file drops, the separate mock server, password sign-in and scheduled import jobs belong to the local Flask version.

Run `npm ci`, `npm run build` and `npm test`. The tests run the same Worker bundle against a temporary D1 database using Miniflare. The deployment archive contains the Sites manifest, Worker and versioned migrations in `dist/`.

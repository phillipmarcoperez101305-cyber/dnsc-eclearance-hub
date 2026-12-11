import qrFactory from 'qrcode-generator';
import snapshot from './demo-snapshot.json';
import programs from './programs.json';
import assets from './assets.generated.js';
import starterManifests from './starter-manifests.json';
import { validatePair } from './imports.js';
import { fetchRegistrar } from './registrar.js';
import { accountEmail, accountPassword, equalSecret, passwordHash, sessionName, sharedSpace } from './accounts.js';

const offices = {
  registrar: 'Registrar’s Office', library: 'College Library',
  accounting: 'Accounting / Cashier', 'student-affairs': 'Student Affairs Office',
};
const courseAccounts = {
  student: { role: 'student', student_id: '2023-59928', office: null },
  cleared: { role: 'student', student_id: '2023-75691', office: null },
  affairs: { role: 'staff', student_id: null, office: 'student-affairs' },
  library: { role: 'staff', student_id: null, office: 'library' },
  cashier: { role: 'staff', student_id: null, office: 'accounting' },
  records: { role: 'staff', student_id: null, office: 'registrar' },
};
const rowsFor = (state) => state.roster ?? snapshot.students;
const activeStudents = (state) => new Map(rowsFor(state).map((row) => [row.id, row]));
const initialRows = (id) => snapshot.offices[id] ?? Object.entries(offices).map(([office, name]) => ({
  office, name, status: office === 'registrar' ? 'CLEARED' : 'HOLD',
  reason: office === 'registrar' ? 'Active enrollment verified.' : 'Awaiting an office record or staff sign-off.',
  source: office === 'registrar' ? 'registrar-api' : null, updated: null,
}));
const lifetime = 8 * 3600;
const slipLifetime = 7 * 86400;
const idPattern = /^[a-zA-Z0-9_-]{32}$/;
const encoder = new TextEncoder();
const emptyState = () => ({
  decisions: {}, requests: {}, affairs: {}, activity: [], next: 0, imports: [], rejects: [],
});

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new ApiError(status, message); };

function safe(response) {
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  response.headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
  return response;
}
function json(value, status = 200) {
  return safe(Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } }));
}
const pagesSessionName = '__Host-dnsc-pages-session';
function pagesRequest(request, env) {
  return Boolean(env.HUB_PAGES_ORIGIN && request.headers.get('Origin') === env.HUB_PAGES_ORIGIN);
}
function cookieName(request, env) {
  return pagesRequest(request, env) ? pagesSessionName : sessionName;
}
function authCookie(request, env, value, age) {
  const cookie = `${cookieName(request, env)}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly`;
  return cookie + (pagesRequest(request, env) ? '; SameSite=None; Partitioned' : '; SameSite=Lax');
}
function withPagesHeaders(response, request, env) {
  if (!new URL(request.url).pathname.startsWith('/api/')) return response;
  response.headers.append('Vary', 'Origin');
  if (!pagesRequest(request, env)) return response;
  response.headers.set('Access-Control-Allow-Origin', env.HUB_PAGES_ORIGIN);
  response.headers.set('Access-Control-Allow-Credentials', 'true');
  return response;
}
function cookie(request, name) {
  const match = request.headers.get('Cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith(name + '='));
  const value = match?.slice(name.length + 1);
  return idPattern.test(value ?? '') ? value : null;
}
function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function randomId() {
  return base64url(crypto.getRandomValues(new Uint8Array(24)));
}
async function sha256(value) {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}
async function hmacKey(env) {
  if (!env.HUB_SLIP_KEY) fail(503, 'Clearance slip signing is temporarily unavailable.');
  return crypto.subtle.importKey('raw', encoder.encode(env.HUB_SLIP_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
const now = () => Math.floor(Date.now() / 1000);
const time = () => new Date().toISOString();
const mask = (id) => `••••-${id.slice(-3)}`;
const keyFor = (student, office) => `${student}/${office}`;
function accountUser(row) {
  const { email, role, student_id, office } = row;
  return { email, role, student_id, office };
}
function db(env) {
  if (!env.DB) fail(503, 'The hosted demo database is unavailable.');
  return env.DB;
}
async function session(request, env) {
  const token = cookie(request, cookieName(request, env));
  if (!token) return null;
  const row = await db(env).prepare('SELECT u.email,u.role,u.student_id,u.office FROM clearance_sessions s JOIN clearance_users u ON u.email=s.email WHERE s.id=? AND s.expires>?')
    .bind(await sha256(token), now()).first();
  return row ? { space: sharedSpace, user: accountUser(row) } : null;
}
async function body(request, required, optional = []) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) fail(415, 'Send a JSON request body.');
  const length = Number(request.headers.get('Content-Length') ?? 0);
  if (length > 4096) fail(413, 'The request is too large.');
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > 4096) fail(413, 'The request is too large.');
  let value;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { fail(400, 'Invalid JSON body.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || required.some((key) => !Object.hasOwn(value, key))
      || Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))) fail(400, 'Unsupported or missing fields.');
  return value;
}
function field(value, limit, optional = false) {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || value.length > limit || (!optional && !value.trim()) || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail(400, 'Enter a valid value for each field.');
  }
  return value.trim();
}
function clearance(data, id) {
  const rows = initialRows(id).map((record) => {
    const key = keyFor(id, record.office);
    return { ...record, ...data.decisions[key], review_pending: Boolean(data.requests[key]) };
  });
  return { offices: rows, overall: rows.every((row) => row.status === 'CLEARED') ? 'CLEARED' : 'HOLD' };
}
async function readSpace(env, space) {
  const row = await db(env).prepare('SELECT revision, data FROM demo_spaces WHERE id=?').bind(space).first();
  if (!row) fail(401, 'Reopen the demo to continue.');
  return { revision: row.revision, data: JSON.parse(row.data) };
}
async function change(env, space, edit) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { revision, data } = await readSpace(env, space);
    const output = edit(data);
    const result = await db(env).prepare('UPDATE demo_spaces SET revision=revision+1,data=? WHERE id=? AND revision=?')
      .bind(JSON.stringify(data), space, revision).run();
    if (result.meta.changes === 1) return output;
  }
  fail(409, 'Another update was made. Please try again.');
}
function event(data, { actor, action, detail, office, student_id }) {
  data.next += 1;
  data.activity.unshift({ event_id: data.next, actor, action, detail, office, student_id, occurred: time() });
  data.activity = data.activity.slice(0, 150);
}
function recordDecision(data, user, student_id, status, reason) {
  const key = keyFor(student_id, user.office);
  event(data, { actor: user.email, action: status, detail: reason, office: user.office, student_id });
  data.decisions[key] = { status, reason, source: 'staff', updated: time(), revision: data.next };
  delete data.requests[key];
  return { student_id, office: user.office, status, reason };
}
function clearanceRevision(data, id) {
  return Math.max(0, ...Object.keys(offices).map((office) => data.decisions[keyFor(id, office)]?.revision ?? 0));
}
function requireRole(current, role) {
  if (!current) fail(401, 'Choose a demo account to continue.');
  if (current.user.role !== role) fail(403, 'This action is unavailable for your role.');
}
function staticResponse(path, method) {
  const asset = assets[path];
  if (!asset) fail(404, 'Page not found.');
  const [type, content] = asset;
  const binary = method === 'HEAD' ? null : Uint8Array.from(atob(content), (character) => character.charCodeAt(0));
  const cache = path.startsWith('/assets/') ? 'public, max-age=86400' : 'no-cache';
  return safe(new Response(binary, { headers: { 'Content-Type': type, 'Cache-Control': cache } }));
}

async function rateLimit(request, env) {
  const minute = Math.floor(now() / 60);
  const address = await sha256(request.headers.get('CF-Connecting-IP') ?? 'local');
  const statements = [
    db(env).prepare('DELETE FROM clearance_login_limits WHERE minute < ?').bind(minute - 2),
    db(env).prepare('INSERT INTO clearance_login_limits VALUES (?,?,1) ON CONFLICT(address,minute) DO UPDATE SET attempts=attempts+1 RETURNING attempts').bind(address, minute),
  ];
  const [, result] = await db(env).batch(statements);
  if (result.results[0].attempts > 12) fail(429, 'Too many sign-in attempts. Wait a minute and try again.');
}

async function issueSession(request, env, user) {
  const token = randomId();
  const previous = cookie(request, cookieName(request, env));
  const queries = [db(env).prepare('DELETE FROM clearance_sessions WHERE expires<=?').bind(now())];
  if (previous) queries.push(db(env).prepare('DELETE FROM clearance_sessions WHERE id=?').bind(await sha256(previous)));
  queries.push(db(env).prepare('INSERT INTO clearance_sessions VALUES (?,?,?)').bind(await sha256(token), user.email, now()+lifetime));
  await db(env).batch(queries);
  const response = json({ user: accountUser(user) });
  response.headers.append('Set-Cookie', authCookie(request, env, token, lifetime));
  return response;
}
async function signIn(request, env) {
  const input = await body(request, ['email', 'password']);
  const email = accountEmail(input.email, fail);
  const password = accountPassword(input.password, fail, 1);
  await rateLimit(request, env);
  const user = await db(env).prepare('SELECT * FROM clearance_users WHERE email=?').bind(email).first();
  const computed = await passwordHash(password, user?.salt ?? 'unavailable-v1-placeholder');
  if (!user || !equalSecret(user.password_hash, computed)) fail(401, 'Email or password is incorrect.');
  return issueSession(request, env, user);
}
function isSiteOwner(request, env) {
  const visitor = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
  return !!(env.HUB_OWNER_EMAIL && request.headers.get('oai-authenticated-user-id') &&
    visitor === env.HUB_OWNER_EMAIL.trim().toLowerCase());
}
const setupComplete = async (env) => Boolean(await db(env).prepare('SELECT id FROM clearance_setup WHERE id=1').first());
async function setup(request, env) {
  if (await setupComplete(env)) fail(409, 'The Registrar account has already been set up.');
  const input = await body(request, ['email', 'password'], ['setup_code']);
  const code = field(input.setup_code, 128, true);
  const email = accountEmail(input.email, fail);
  const password = accountPassword(input.password, fail);
  await rateLimit(request, env);
  if (env.HUB_OWNER_EMAIL) {
    if (!isSiteOwner(request, env)) fail(403, 'Sign in as the Site owner to set up the first Registrar account.');
  } else if (!env.HUB_SETUP_KEY || !equalSecret(env.HUB_SETUP_KEY, code)) {
    fail(403, 'The setup code is incorrect.');
  }
  const salt = randomId();
  const computed = await passwordHash(password, salt);
  const user = { email, role: 'admin', student_id: null, office: null };
  try {
    await db(env).batch([
      db(env).prepare('INSERT INTO clearance_setup VALUES (1)'),
      db(env).prepare('INSERT INTO clearance_users VALUES (?,?,?,?,?,?)').bind(email, user.role, null, null, salt, computed),
      db(env).prepare('INSERT INTO demo_spaces(id,data) VALUES (?,?)').bind(sharedSpace, JSON.stringify(emptyState())),
    ]);
  } catch (error) {
    if (await setupComplete(env)) fail(409, 'The Registrar account has already been set up.');
    throw error;
  }
  return issueSession(request, env, user);
}

async function createAccount(request, env, data) {
  const input = await body(request, ['email', 'password', 'role'], ['student_id', 'office']);
  const email = accountEmail(input.email, fail);
  const password = accountPassword(input.password, fail);
  const { role } = input;
  if (!['student', 'staff', 'admin'].includes(role)) fail(400, 'Choose a valid role.');
  const student_id = input.student_id || null;
  const office = input.office || null;
  if (role === 'student' && (typeof student_id !== 'string' || !activeStudents(data).has(student_id) || office !== null)) fail(400, 'Select an active student and leave office blank.');
  if (role === 'staff' && (typeof office !== 'string' || !Object.hasOwn(offices, office) || student_id !== null)) fail(400, 'Select a campus office and leave student ID blank.');
  if (role === 'admin' && (office !== null || student_id !== null)) fail(400, 'Administrators do not have a student ID or office assignment.');
  const salt = randomId();
  const computed = await passwordHash(password, salt);
  try {
    await db(env).prepare('INSERT INTO clearance_users VALUES (?,?,?,?,?,?)')
      .bind(email, role, student_id, office, salt, computed).run();
  } catch (error) {
    if (String(error.message).includes('UNIQUE constraint')) fail(409, 'That email or student ID already has an account.');
    throw error;
  }
  return json({ user: { email, role, student_id, office } }, 201);
}

async function listAccounts(database) {
  const { results } = await database.prepare('SELECT email,role,student_id,office FROM clearance_users ORDER BY role,email').all();
  return results;
}

async function prepareCourseLogins(request, env, data) {
  const { passwords } = await body(request, ['passwords']);
  const slots = Object.entries(courseAccounts);
  if (!passwords || Object.keys(passwords).length !== slots.length || slots.some(([key]) =>
    !Object.hasOwn(passwords, key) || typeof passwords[key] !== 'string' || !/^[a-f0-9]{48}$/.test(passwords[key]))) {
    fail(400, 'The download needs a generated password for each course account.');
  }
  const database = db(env);
  const roster = activeStudents(data);
  const accounts = await listAccounts(database);
  const skipped = [];
  const inserts = [];
  const matched = {};
  for (const [key, { role, student_id, office }] of slots) {
    const email = `${key}@example.test`;
    const sameAssignment = (account) => account.role === role && account.student_id === student_id && account.office === office;
    if (student_id && roster.get(student_id)?.email !== `student-${student_id}@example.test`) {
      skipped.push(`Course student ${student_id} is absent from the active course roster.`);
      continue;
    }
    const existing = accounts.find((account) => account.email === email);
    if (existing && sameAssignment(existing)) {
      const row = await database.prepare('SELECT salt,password_hash FROM clearance_users WHERE email=?').bind(email).first();
      if (row && equalSecret(row.password_hash, await passwordHash(passwords[key], row.salt))) matched[email] = key;
      continue;
    }
    if (accounts.some(sameAssignment)) continue;
    if (existing) {
      skipped.push(`${email} is already assigned to another account.`);
      continue;
    }
    const salt = randomId();
    const hash = await passwordHash(passwords[key], salt);
    const statement = database.prepare(`INSERT OR IGNORE INTO clearance_users (email,role,student_id,office,salt,password_hash)
      SELECT ?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM clearance_users WHERE role=? AND student_id IS ? AND office IS ?)`)
      .bind(email, role, student_id, office, salt, hash, role, student_id, office);
    inserts.push({ statement, email, key });
  }
  if (inserts.length) {
    const results = await database.batch(inserts.map(({ statement }) => statement));
    results.forEach(({ meta }, index) => {
      const { email, key } = inserts[index];
      if (meta.changes === 1) matched[email] = key;
    });
  }
  return json({ accounts: await listAccounts(database), matched, skipped });
}

async function signOut(request, env) {
  const token = cookie(request, cookieName(request, env));
  if (token) await db(env).prepare('DELETE FROM clearance_sessions WHERE id=?').bind(await sha256(token)).run();
  return safe(new Response(null, { status: 204, headers: {
    'Cache-Control': 'no-store', 'Set-Cookie': authCookie(request, env, '', 0),
  } }));
}
async function issueSlip(env, current, data, origin) {
  const id = current.user.student_id;
  if (clearance(data, id).overall !== 'CLEARED') fail(409, 'All offices must be cleared before a slip can be issued.');
  const verificationURL = new URL(env.HUB_PUBLIC_VERIFY_URL ?? origin);
  if (verificationURL.protocol !== 'https:' || verificationURL.username || verificationURL.password) {
    fail(503, 'The clearance verification address is unavailable.');
  }
  const key = await hmacKey(env);
  const nonce = randomId().slice(0, 16);
  const issued = now();
  const expires = issued + slipLifetime;
  await db(env).prepare('INSERT INTO demo_slips VALUES (?,?,?,?,?,?)')
    .bind(nonce, current.space, id, clearanceRevision(data, id), issued, expires).run();
  const signature = base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(nonce))));
  const token = `${nonce}.${signature}`;
  verificationURL.hash = 'verify/' + token;
  const qr = qrFactory(0, 'M');
  qr.addData(verificationURL.href);
  qr.make();
  return json({
    token, qr: 'data:image/svg+xml;base64,' + btoa(qr.createSvgTag(4, 16)),
    expires, student_id: mask(id),
  }, 201);
}
async function verifySlip(request, env) {
  const token = field((await body(request, ['token'])).token, 61);
  if (!/^[\w-]{16}\.[\w-]{43}$/.test(token)) fail(400, 'Enter a valid clearance code.');
  const [nonce, signature] = token.split('.');
  const bytes = Uint8Array.from(atob(signature.replaceAll('-', '+').replaceAll('_', '/') + '='), (character) => character.charCodeAt(0));
  if (base64url(bytes) !== signature || !await crypto.subtle.verify('HMAC', await hmacKey(env), bytes, encoder.encode(nonce))) {
    fail(404, 'Clearance code could not be verified.');
  }
  const slip = await db(env).prepare('SELECT * FROM demo_slips WHERE id=?').bind(nonce).first();
  if (!slip) fail(404, 'Clearance code could not be verified.');
  if (slip.expires <= now()) fail(410, 'Clearance code expired.');
  const { data } = await readSpace(env, slip.space);
  if (!activeStudents(data).has(slip.student) || clearanceRevision(data, slip.student) !== slip.revision) fail(410, 'The student’s clearance changed after the slip was issued.');
  return json({ valid: true, student_id: mask(slip.student), issued: slip.issued, expires: slip.expires });
}

let calendar;
async function deadline() {
  if (calendar && calendar.validUntil > Date.now()) return json(calendar.value);
  try {
    const response = await fetch('https://date.nager.at/api/v3/PublicHolidays/2026/PH', { signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error('Holiday calendar failed');
    const holidays = new Set((await response.json()).filter((row) => row.countryCode === 'PH' && row.global).map((row) => row.date));
    if (!holidays.size) throw new Error('Empty holiday calendar');
    const current = new Date('2026-12-07T00:00:00Z');
    for (let remaining = 10; remaining > 0;) {
      current.setUTCDate(current.getUTCDate() + 1);
      if (current.getUTCDay() % 6 && !holidays.has(current.toISOString().slice(0, 10))) remaining--;
    }
    const value = { date: current.toISOString().slice(0, 10), source: 'Nager.Date', cached_fallback: false };
    calendar = { value, validUntil: Date.now() + 3600_000 };
    return json(value);
  } catch {
    if (calendar) return json({ ...calendar.value, cached_fallback: true });
    fail(503, 'The Philippine holiday calendar is temporarily unavailable.');
  }
}
function exportReport(data, format) {
  const fields = ['student_id', 'overall', ...Object.keys(offices).map((name) => name.replace('-', '_'))];
  const rows = rowsFor(data).map((student) => {
    const status = clearance(data, student.id);
    return { student_id: mask(student.id), overall: status.overall,
      ...Object.fromEntries(status.offices.map((office) => [office.office.replace('-', '_'), office.status])) };
  });
  const headers = { 'Content-Disposition': `attachment; filename="clearance-report.${format}"`, 'Cache-Control': 'no-store' };
  if (format === 'csv') {
    headers['Content-Type'] = 'text/csv; charset=utf-8';
    return safe(new Response('\ufeff' + [fields.join(','), ...rows.map((row) => fields.map((key) => row[key]).join(','))].join('\r\n'), { headers }));
  }
  if (format === 'xml') {
    headers['Content-Type'] = 'application/xml; charset=utf-8';
    return safe(new Response('<?xml version="1.0" encoding="UTF-8"?><clearance_report>' + rows.map((row) =>
      '<student>' + fields.map((key) => `<${key}>${row[key]}</${key}>`).join('') + '</student>').join('') + '</clearance_report>', { headers }));
  }
  return safe(Response.json({ records: rows }, { headers }));
}

async function stageFile(request, env, owner) {
  if (!request.headers.get('Content-Type')?.startsWith('multipart/form-data;')) fail(415, 'Attach the office file and manifest.');
  const length = Number(request.headers.get('Content-Length') ?? 0);
  if (!length || length > 150_000) fail(413, 'Keep the file pair under 150 KB.');
  let form;
  try { form = await request.formData(); }
  catch { fail(400, 'The file upload could not be parsed.'); }
  if ([...form.keys()].length !== 2 || form.getAll('export_file').length !== 1 || form.getAll('manifest').length !== 1) {
    fail(400, 'Upload one export and one manifest.');
  }
  const file = form.get('export_file'), manifest = form.get('manifest');
  if (!(file instanceof File) || !(manifest instanceof File) || !file.size || !manifest.size
      || !/^(library_export_\d{4}-\d{2}-\d{2}\.xml|accounting_balances_\d{4}-\d{2}-\d{2}\.csv)$/.test(file.name)
      || manifest.name !== `${file.name}.manifest.json` || manifest.size > 4096) fail(400, 'The export or manifest filename does not match the course format.');
  const id = randomId();
  await db(env).prepare("INSERT INTO clearance_drop_files VALUES (?,?,?,?,?,?,'queued',NULL)")
    .bind(id, file.name, await file.arrayBuffer(), await manifest.text(), owner, time()).run();
  return id;
}

async function processFile(env, row) {
  let result;
  try {
    result = await validatePair(row.filename, new Uint8Array(row.payload), row.manifest, env.HUB_IMPORT_KEY,
      starterManifests, activeStudents((await readSpace(env, sharedSpace)).data), env.HUB_ACCOUNTING_TERM ?? '1S 2026-2027');
  } catch (error) {
    const reason = String(error.message).slice(0, 250);
    await db(env).prepare("UPDATE clearance_drop_files SET status='quarantined',reason=? WHERE id=? AND status='queued'").bind(reason,row.id).run();
    return { status: 'quarantined', reason };
  }
  const outcome = await change(env, sharedSpace, (state) => {
    const prior = state.imports.find((entry) => entry.nonce === result.nonce || (entry.source === result.source && entry.hash === result.hash));
    if (prior?.id === row.id) return { status: 'archived', accepted: prior.accepted, rejected: prior.rejected };
    if (prior || starterManifests.some((entry) => entry.nonce === result.nonce || (entry.source === result.source && entry.sha256 === result.hash))) {
      return { status: 'quarantined', reason: 'This signed office export has already been processed.' };
    }
    if (state.imports.some((entry) => entry.source === result.source && entry.exported > result.exported)) {
      return { status: 'quarantined', reason: 'This export is older than the most recent accepted snapshot.' };
    }
    const occurred = time();
    const currentStudents = activeStudents(state);
    if (result.accepted.some((row) => !currentStudents.has(row.id))) fail(409, 'The Registrar roster changed during import. Process this queued file again.');
    for (const record of result.accepted) {
      const { id: student_id, status, reason } = record;
      const key = keyFor(student_id, result.source);
      const current = clearance(state, student_id).offices.find((entry) => entry.office === result.source);
      if (current.status === status && current.reason === reason) continue;
      event(state, { actor: 'signed-import', action: status, detail: reason, office: result.source, student_id });
      state.decisions[key] = { status, reason, source: 'signed-import', updated: occurred, revision: state.next };
      delete state.requests[key];
    }
    state.rejects = result.rejected.map((entry) => ({ ...entry, filename: row.filename, occurred })).concat(state.rejects).slice(0, 100);
    const accepted = result.accepted.length, rejected = result.rejected.length;
    state.imports.unshift({ id: row.id, file_name: row.filename, source: result.source, exported: result.exported,
      nonce: result.nonce, hash: result.hash, accepted, rejected, processed: occurred });
    event(state, { actor: row.owner, action: 'IMPORT', detail: `${row.filename}: ${accepted} accepted, ${rejected} rejected`, office: result.source, student_id: null });
    return { status: 'archived', accepted, rejected };
  });
  await db(env).prepare("UPDATE clearance_drop_files SET status=?,reason=? WHERE id=? AND status='queued'")
    .bind(outcome.status, outcome.reason ?? null, row.id).run();
  return outcome;
}

async function executeImports(env, ids) {
  const statement = ids?.length
    ? db(env).prepare("SELECT * FROM clearance_drop_files WHERE status='queued' AND id=?").bind(ids[0])
    : db(env).prepare("SELECT * FROM clearance_drop_files WHERE status='queued' ORDER BY created LIMIT 10");
  const { results } = await statement.all();
  const outcomes = [];
  for (const row of results) outcomes.push({ file: row.filename, ...await processFile(env, row) });
  return outcomes;
}

async function route(request, env) {
  const { pathname, searchParams, origin } = new URL(request.url);
  const { method } = request;
  if (!pathname.startsWith('/api/')) {
    if (!['GET', 'HEAD'].includes(method)) fail(405, 'Method unavailable.');
    if (env.HUB_PUBLIC_VERIFY_URL && (pathname === '/' || (pathname === '/owner' && await setupComplete(env)))) {
      const target = new URL(env.HUB_PUBLIC_VERIFY_URL);
      if (target.protocol === 'https:' && target.origin !== origin && !target.username && !target.password) {
        return safe(new Response(null, {
          status: 302,
          headers: { Location: target.href, 'Cache-Control': 'no-store' },
        }));
      }
    }
    return staticResponse(pathname === '/owner' ? '/' : pathname, method);
  }
  const pages = pagesRequest(request, env);
  if (method === 'OPTIONS' && pages) {
    const requestedMethod = request.headers.get('Access-Control-Request-Method');
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(requestedMethod) ||
        pathname === '/api/setup' || (request.headers.get('Access-Control-Request-Headers') ?? '')
          .split(',').some((header) => !['', 'content-type'].includes(header.trim().toLowerCase()))) {
      fail(403, 'This cross-site request is unavailable.');
    }
    return safe(new Response(null, { status: 204, headers: {
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
    } }));
  }
  const endpoint = `${method} ${pathname}`;
  const report = endpoint === 'GET /api/reports';
  if ([...searchParams].some(([key]) => key !== 'format' || !report) || searchParams.getAll('format').length > 1) fail(400, 'Unsupported query parameter.');
  if (!['GET', 'HEAD'].includes(method)) {
    const suppliedOrigin = request.headers.get('Origin');
    if (pages ? pathname === '/api/setup' :
      (suppliedOrigin && suppliedOrigin !== origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
      fail(403, 'Cross-site requests are unavailable.');
    }
  }
  switch (endpoint) {
    case 'GET /api/config': return json({ course_hosted: true, setup_required: !await setupComplete(env), owner_signed_in: isSiteOwner(request, env),
      owner_setup: Boolean(env.HUB_OWNER_EMAIL), registrar_sync: Boolean(env.HUB_REGISTRAR_URL && env.HUB_REGISTRAR_KEY), term: '1st Semester, AY 2026–2027' });
    case 'GET /api/programs': return json(programs);
    case 'POST /api/setup': return setup(request, env);
    case 'POST /api/login': return signIn(request, env);
    case 'DELETE /api/session': return signOut(request, env);
    case 'POST /api/slips/verify': return verifySlip(request, env);
  }
  const current = await session(request, env);
  if (endpoint === 'GET /api/session') return json({ user: current?.user ?? null });
  if (!current) fail(401, 'Sign in to the Hub to continue.');
  if (endpoint === 'GET /api/deadline') return deadline();
  const { user, space } = current;
  const { data } = await readSpace(env, space);

  if (pathname.startsWith('/api/me/')) {
    requireRole(current, 'student');
    const id = user.student_id;
    const currentStudent = activeStudents(data).get(id);
    if (!currentStudent) fail(403, 'This account no longer has an active enrollment.');
    if (endpoint === 'GET /api/me/clearance') {
      return json({ student: currentStudent, ...clearance(data, id),
        activity: [...data.activity, ...snapshot.activity].filter((entry) => entry.student_id === id).slice(0, 50) });
    }
    if (endpoint === 'POST /api/me/slips') {
      await body(request, []);
      return issueSlip(env, current, data, origin);
    }
    if (endpoint === 'POST /api/me/requests') {
      const input = await body(request, ['office'], ['note']);
      const office = field(input.office, 30);
      const note = field(input.note, 250, true);
      if (!Object.hasOwn(offices, office)) fail(400, 'Unknown office.');
      return json(await change(env, space, (state) => {
        const record = clearance(state, id).offices.find((row) => row.office === office);
        if (record.status !== 'HOLD' || record.review_pending) fail(409, 'A review is unavailable for this office status.');
        state.requests[keyFor(id, office)] = { note, created: time() };
        event(state, { actor: user.email, action: 'REVIEW_REQUESTED', detail: note, office, student_id: id });
        return { id: state.next, office, status: 'PENDING' };
      }), 201);
    }
  }
  if (pathname.startsWith('/api/staff/')) {
    requireRole(current, 'staff');
    if (endpoint === 'GET /api/staff/queue') {
      return json({
        office: user.office, name: offices[user.office], students: rowsFor(data).map((student) => ({
          ...clearance(data, student.id).offices.find((row) => row.office === user.office),
          id: student.id, name: student.name, program: student.program,
          note: data.requests[keyFor(student.id, user.office)]?.note ?? null,
          affairs: user.office === 'student-affairs' ? data.affairs[student.id] ?? null : null,
        })),
      });
    }
    const match = /^\/api\/staff\/students\/([0-9]{4}-[0-9]{5})\/(decision|affairs)$/.exec(pathname);
    if (method === 'PUT' && match) {
      const [, student, operation] = match;
      if (!activeStudents(data).has(student)) fail(404, 'Active student not found.');
      if (operation === 'affairs') {
        if (user.office !== 'student-affairs') fail(403, 'Only Student Affairs staff may edit this record.');
        const { memberships, unreturned } = await body(request, ['memberships', 'unreturned']);
        const clubs = field(memberships, 180, true);
        if (!Number.isInteger(unreturned) || unreturned < 0 || unreturned > 99) fail(400, 'Enter a whole number from 0 to 99.');
        return json(await change(env, space, (state) => {
          state.affairs[student] = { memberships: clubs, unreturned };
          return recordDecision(state, user, student, unreturned ? 'HOLD' : 'CLEARED',
            unreturned ? `Unreturned equipment: ${unreturned}.` : 'No outstanding equipment.');
        }));
      }
      const { status, reason } = await body(request, ['status', 'reason']);
      if (!['CLEARED', 'HOLD'].includes(status)) fail(400, 'Status must be CLEARED or HOLD.');
      const explanation = field(reason, 250);
      return json(await change(env, space, (state) => {
        if (status === 'CLEARED' && user.office === 'student-affairs' && state.affairs[student]?.unreturned) {
          fail(409, 'Resolve outstanding equipment first.');
        }
        return recordDecision(state, user, student, status, explanation);
      }));
    }
  }
  if (report || pathname.startsWith('/api/admin/')) requireRole(current, 'admin');
  switch (endpoint) {
    case 'GET /api/admin/overview': {
      const statuses = rowsFor(data).map((student) => clearance(data, student.id));
      return json({ total: statuses.length, cleared: statuses.filter((row) => row.overall === 'CLEARED').length,
        offices: Object.entries(offices).map(([office, name]) => ({ office, name,
          holds: statuses.filter((row) => row.offices.some((entry) => entry.office === office && entry.status === 'HOLD')).length })),
        imports: [...data.imports, ...snapshot.imports] });
    }
    case 'GET /api/admin/accounts': {
      return json({ accounts: await listAccounts(db(env)), students: rowsFor(data).map(({ id, name, program }) => ({ id, name, program })), offices });
    }
    case 'POST /api/admin/accounts': return createAccount(request, env, data);
    case 'POST /api/admin/accounts/course-logins': return prepareCourseLogins(request, env, data);
    case 'POST /api/admin/sync': {
      await body(request, []);
      if (!env.HUB_REGISTRAR_URL || !env.HUB_REGISTRAR_KEY) fail(503, 'No Registrar API is configured for this Site.');
      let records;
      try { records = await fetchRegistrar(env.HUB_REGISTRAR_URL, env.HUB_REGISTRAR_KEY); }
      catch (error) { fail(502, String(error.message || 'Registrar sync failed.')); }
      await change(env, sharedSpace, (state) => {
        const allIds = new Set(records.map((row) => row.id));
        for (const prior of rowsFor(state)) {
          if (!allIds.has(prior.id)) {
            event(state, { actor: user.email, action: 'HOLD', detail: 'Not in the active Registrar roster.', office: 'registrar', student_id: prior.id });
            state.decisions[keyFor(prior.id, 'registrar')] = { status: 'HOLD', reason: 'No active enrollment.', revision: state.next };
          }
        }
        for (const record of records) {
          const key = keyFor(record.id, 'registrar');
          if (state.decisions[key]?.reason === 'No active enrollment.') {
            event(state, { actor: user.email, action: 'CLEARED', detail: 'Active enrollment verified.', office: 'registrar', student_id: record.id });
            state.decisions[key] = { status: 'CLEARED', reason: 'Active enrollment verified.', source: 'registrar-api', updated: time(), revision: state.next };
          }
        }
        state.roster = records;
        event(state, { actor: user.email, action: 'ROSTER_SYNC', detail: `${records.length} active records.`, office: 'registrar', student_id: null });
      });
      return json({ roster: records.length });
    }
    case 'POST /api/admin/imports': {
      const id = await stageFile(request, env, user.email);
      const [outcome] = await executeImports(env, [id]);
      return json(outcome ?? { status: 'queued' }, 201);
    }
    case 'POST /api/admin/imports/process': {
      await body(request, []);
      return json({ files: await executeImports(env) });
    }
    case 'GET /api/admin/rejects': {
      const files = await db(env).prepare("SELECT filename,reason,created AS occurred FROM clearance_drop_files WHERE status='quarantined' ORDER BY created DESC LIMIT 25").all();
      return json({ records: [...files.results, ...data.rejects, ...snapshot.rejects] });
    }
    case 'GET /api/admin/audit': return json({ records: [...data.activity, ...snapshot.activity].slice(0, 100).map((row) => ({
      ...row, student_id: row.student_id ? mask(row.student_id) : null,
    })) });
    case 'GET /api/reports': {
      const format = searchParams.get('format') ?? 'json';
      if (!['csv', 'json', 'xml'].includes(format)) fail(400, 'Report format must be csv, json or xml.');
      return exportReport(data, format);
    }
  }
  fail(404, 'Endpoint unavailable.');
}

export default {
  async fetch(request, env) {
    try {
      return withPagesHeaders(await route(request, env), request, env);
    } catch (error) {
      if (error instanceof ApiError) return withPagesHeaders(json({ error: error.message }, error.status), request, env);
      console.error('Hub request failed', error?.name, error?.message);
      return withPagesHeaders(json({ error: 'The Hub could not complete your request.' }, 500), request, env);
    }
  },
};

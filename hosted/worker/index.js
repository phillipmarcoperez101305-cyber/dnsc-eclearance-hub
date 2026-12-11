import qrFactory from 'qrcode-generator';
import snapshot from './demo-snapshot.json';
import programs from './programs.json';
import assets from './assets.generated.js';

const offices = {
  registrar: 'Registrar’s Office', library: 'College Library',
  accounting: 'Accounting / Cashier', 'student-affairs': 'Student Affairs Office',
};
const accounts = {
  student: ['student@example.test', 'student', '2023-59928'],
  cleared: ['cleared@example.test', 'student', '2023-75691'],
  staff: ['affairs@example.test', 'staff', null, 'student-affairs'],
  admin: ['registrar@example.test', 'admin'],
  library: ['library@example.test', 'staff', null, 'library'],
  accounting: ['cashier@example.test', 'staff', null, 'accounting'],
  registrar: ['records@example.test', 'staff', null, 'registrar'],
};
const students = new Map(snapshot.students.map((row) => [row.id, row]));
const sessionName = '__Host-dnsc-demo-session';
const spaceName = '__Host-dnsc-demo-space';
const lifetime = 8 * 3600;
const slipLifetime = 7 * 86400;
const idPattern = /^[a-zA-Z0-9_-]{32}$/;
const encoder = new TextEncoder();
const emptyState = () => ({ decisions: {}, requests: {}, affairs: {}, activity: [], next: 0 });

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
function authCookie(name, value, age) {
  return `${name}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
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
function accountUser(account) {
  const [email, role, student_id = null, office = null] = accounts[account];
  return { email, role, student_id, office };
}
function db(env) {
  if (!env.DB) fail(503, 'The hosted demo database is unavailable.');
  return env.DB;
}
async function session(request, env) {
  const token = cookie(request, sessionName);
  if (!token) return null;
  const row = await db(env).prepare('SELECT space, account FROM demo_sessions WHERE id=? AND expires>?').bind(await sha256(token), now()).first();
  return row && Object.hasOwn(accounts, row.account) ? { space: row.space, user: accountUser(row.account) } : null;
}
async function body(request, required, optional = []) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) fail(415, 'Send a JSON request body.');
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
  const rows = snapshot.offices[id].map((record) => {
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

async function openDemo(request, env) {
  const selected = field((await body(request, ['account'])).account, 20);
  if (!Object.hasOwn(accounts, selected)) fail(400, 'Unknown demo account.');
  let space = cookie(request, spaceName);
  if (!space || !await db(env).prepare('SELECT id FROM demo_spaces WHERE id=?').bind(space).first()) {
    space = randomId();
    await db(env).prepare('INSERT INTO demo_spaces(id,data) VALUES (?,?)').bind(space, JSON.stringify(emptyState())).run();
  }
  const previous = cookie(request, sessionName);
  const token = randomId();
  const queries = [db(env).prepare('INSERT INTO demo_sessions VALUES (?,?,?,?)').bind(await sha256(token), space, selected, now() + lifetime)];
  if (previous) queries.unshift(db(env).prepare('DELETE FROM demo_sessions WHERE id=?').bind(await sha256(previous)));
  await db(env).batch(queries);
  const response = json({ user: accountUser(selected) });
  response.headers.append('Set-Cookie', authCookie(spaceName, space, 30 * 86400));
  response.headers.append('Set-Cookie', authCookie(sessionName, token, lifetime));
  return response;
}
async function signOut(request, env) {
  const token = cookie(request, sessionName);
  if (token) await db(env).prepare('DELETE FROM demo_sessions WHERE id=?').bind(await sha256(token)).run();
  return safe(new Response(null, { status: 204, headers: {
    'Cache-Control': 'no-store', 'Set-Cookie': authCookie(sessionName, '', 0),
  } }));
}
async function issueSlip(env, current, data, origin) {
  const id = current.user.student_id;
  if (clearance(data, id).overall !== 'CLEARED') fail(409, 'All offices must be cleared before a slip can be issued.');
  const key = await hmacKey(env);
  const nonce = randomId().slice(0, 16);
  const issued = now();
  const expires = issued + slipLifetime;
  await db(env).prepare('INSERT INTO demo_slips VALUES (?,?,?,?,?,?)')
    .bind(nonce, current.space, id, clearanceRevision(data, id), issued, expires).run();
  const signature = base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(nonce))));
  const token = `${nonce}.${signature}`;
  const qr = qrFactory(0, 'M');
  qr.addData(`${origin}/#verify/${token}`);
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
  if (clearanceRevision(data, slip.student) !== slip.revision) fail(410, 'The student’s clearance changed after the slip was issued.');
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
  const rows = snapshot.students.map((student) => {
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

async function route(request, env) {
  const { pathname, searchParams, origin } = new URL(request.url);
  const { method } = request;
  if (!pathname.startsWith('/api/')) {
    if (!['GET', 'HEAD'].includes(method)) fail(405, 'Method unavailable.');
    return staticResponse(pathname, method);
  }
  const endpoint = `${method} ${pathname}`;
  const report = endpoint === 'GET /api/reports';
  if ([...searchParams].some(([key]) => key !== 'format' || !report) || searchParams.getAll('format').length > 1) fail(400, 'Unsupported query parameter.');
  if (!['GET', 'HEAD'].includes(method)) {
    if (request.headers.get('Origin') && request.headers.get('Origin') !== origin ||
      request.headers.get('Sec-Fetch-Site') === 'cross-site') fail(403, 'Cross-site requests are unavailable.');
  }
  switch (endpoint) {
    case 'GET /api/config': return json({ demo: true, hosted_demo: true, term: '1st Semester, AY 2026–2027' });
    case 'GET /api/programs': return json(programs);
    case 'POST /api/demo': return openDemo(request, env);
    case 'DELETE /api/session': return signOut(request, env);
    case 'POST /api/slips/verify': return verifySlip(request, env);
  }
  const current = await session(request, env);
  if (endpoint === 'GET /api/session') return json({ user: current?.user ?? null });
  if (!current) fail(401, 'Choose a demo account to continue.');
  if (endpoint === 'GET /api/deadline') return deadline();
  const { user, space } = current;
  const { data } = await readSpace(env, space);

  if (pathname.startsWith('/api/me/')) {
    requireRole(current, 'student');
    const id = user.student_id;
    if (endpoint === 'GET /api/me/clearance') {
      return json({ student: students.get(id), ...clearance(data, id),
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
        office: user.office, name: offices[user.office], students: snapshot.students.map((student) => ({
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
      if (!students.has(student)) fail(404, 'Active student not found.');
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
      const statuses = snapshot.students.map((student) => clearance(data, student.id));
      return json({ total: statuses.length, cleared: statuses.filter((row) => row.overall === 'CLEARED').length,
        offices: Object.entries(offices).map(([office, name]) => ({ office, name,
          holds: statuses.filter((row) => row.offices.some((entry) => entry.office === office && entry.status === 'HOLD')).length })),
        imports: snapshot.imports });
    }
    case 'GET /api/admin/rejects': return json({ records: snapshot.rejects });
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
      return await route(request, env);
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message }, error.status);
      console.error('Hub request failed', error?.name, error?.message);
      return json({ error: 'The Hub could not complete your request.' }, 500);
    }
  },
};

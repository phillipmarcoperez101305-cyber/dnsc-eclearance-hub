import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import qrFactory from 'qrcode-generator';

const origin = 'https://hub.example.test';
const pagesOrigin = 'https://example.github.io';
const pagesURL = pagesOrigin + '/dnsc-eclearance-hub/';
const key = 'course-test-import-key';
const testPassword = 'course-test-passphrase';
let runtime;
before(async () => {
  runtime = new Miniflare({
    modules: true, scriptPath: 'dist/server/index.js',
    d1Databases: { DB: 'dnsctest' },
    bindings: { HUB_SLIP_KEY: 'test-signing-key-for-dnsc-slips', HUB_SETUP_KEY: 'test-setup-code', HUB_IMPORT_KEY: key, HUB_PAGES_ORIGIN: pagesOrigin, HUB_PUBLIC_VERIFY_URL: pagesURL },
    compatibilityDate: '2025-10-01',
  });
  const db = await runtime.getD1Database('DB');
  for (const migration of (await readdir('drizzle')).filter((file) => file.endsWith('.sql')).sort()) {
    const statements = (await readFile('drizzle/' + migration,'utf8')).split('--> statement-breakpoint');
    await db.batch(statements.map((sql) => db.prepare(sql.trim())));
  }
});
after(async () => { await runtime?.dispose(); });

function client() {
  const cookies = new Map();
  return async (path, data, method = data === undefined ? 'GET' : 'POST') => {
    const headers = new Headers({ Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') });
    if (method !== 'GET') headers.set('Origin', origin);
    const isForm = data instanceof FormData;
    if (data !== undefined && !isForm) headers.set('Content-Type', 'application/json');
    const request = new Request(origin + path, { method, headers, body: data === undefined || isForm ? data : JSON.stringify(data) });
    if (isForm) request.headers.set('Content-Length', String((await request.clone().arrayBuffer()).byteLength));
    const response = await runtime.dispatchFetch(request.url, {
      method: request.method, headers: request.headers, body: request.body ? await request.arrayBuffer() : undefined,
    });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split('=');
      if (value) cookies.set(name, value);
      else cookies.delete(name);
    }
    return response;
  };
}
const json = async (res) => (await res).json();
const admin = client();
const student = client();
const staff = client();
const cleared = client();
const stranger = client();

const logIn = (call, email, password = testPassword) => call('/api/login', { email, password });

test('setup is secured and demo bypass is unavailable', async () => {
  const landing = await runtime.dispatchFetch(origin + '/', { redirect: 'manual' });
  assert.equal(landing.status, 302);
  assert.equal(landing.headers.get('Location'), pagesURL);
  assert.equal((await stranger('/owner')).status, 200);
  assert.equal((await json(stranger('/api/config'))).setup_required, true);
  assert.equal((await stranger('/api/me/clearance')).status,401);
  assert.notEqual((await stranger('/api/demo', { account: 'admin' })).status, 200);
  assert.equal((await stranger('/api/setup', { setup_code: 'bad', email: 'registrar@project.test', password: testPassword })).status, 403);
  assert.equal((await admin('/api/setup', { setup_code: 'test-setup-code', email: 'registrar@project.test', password: testPassword })).status, 200);
  assert.equal((await stranger('/api/setup', { setup_code: 'test-setup-code', email: 'other@project.test', password: testPassword })).status, 409);
  const closedSetup = await runtime.dispatchFetch(origin + '/owner', { redirect: 'manual' });
  assert.equal(closedSetup.status, 302);
  assert.equal(closedSetup.headers.get('Location'), pagesURL);
});

test('Registrar provisions password-protected student and office accounts', async () => {
  for (const account of [
    { email:'student@project.test', role:'student',student_id:'2023-59928' },
    { email:'cleared@project.test', role:'student',student_id:'2023-75691' },
    { email:'affairs@project.test',role:'staff',office:'student-affairs' },
  ]) assert.equal((await admin('/api/admin/accounts', {...account,password:testPassword})).status,201);
  assert.equal((await admin('/api/admin/accounts',{email:'taken@project.test',role:'student',student_id:'2023-59928',password:testPassword})).status,409);
  assert.equal((await logIn(student,'student@project.test','wrong')).status,401);
  assert.equal((await logIn(student,'student@project.test')).status,200);
  assert.equal((await logIn(staff,'affairs@project.test')).status,200);
  assert.equal((await logIn(cleared,'cleared@project.test')).status,200);
  assert.equal((await student('/api/admin/accounts')).status,403);
  assert.equal((await json(admin('/api/admin/accounts'))).accounts.length,4);
});

test('authentic shared student and staff accounts see the same clearance', async () => {
  assert.equal((await student('/api/me/requests',{office:'student-affairs',note:'Ready for clearance'})).status,201);
  assert.equal((await student('/api/me/requests',{office:'student-affairs'})).status,409);
  const entry=(await json(staff('/api/staff/queue'))).students.find((row)=>row.id==='2023-59928');
  assert.equal(entry.note,'Ready for clearance');
  assert.equal((await staff('/api/staff/students/2023-59928/decision',{status:'CLEARED',reason:'Reviewed'},'PUT')).status,200);
  assert.equal((await json(student('/api/me/clearance'))).offices.find((row)=>row.office==='student-affairs').status,'CLEARED');
  assert.ok((await json(admin('/api/admin/audit'))).records.some((row)=>row.actor==='affairs@project.test'&&row.action==='CLEARED'));
});

test('public QR verification and revocation on current clearance', async () => {
  const slip = await json(cleared('/api/me/slips', {}));
  assert.match(slip.token, /^[\w-]{16}\.[\w-]{43}$/);
  const expectedQR = qrFactory(0, 'M');
  expectedQR.addData(`${pagesURL}#verify/${slip.token}`);
  expectedQR.make();
  assert.equal(slip.qr, 'data:image/svg+xml;base64,' + btoa(expectedQR.createSvgTag(4, 16)));
  assert.equal((await json(stranger('/api/slips/verify', {token:slip.token}))).valid,true);
  assert.equal((await staff('/api/staff/students/2023-75691/affairs',{memberships:'',unreturned:1},'PUT')).status,200);
  assert.equal((await stranger('/api/slips/verify',{token:slip.token})).status,410);
  assert.equal((await cleared('/api/me/slips',{})).status,409);
});

function signedExport(content, nonce) {
  const file = 'accounting_balances_2026-12-10.csv';
  const fields = {
    file, source: 'accounting', sha256: createHash('sha256').update(content).digest('hex'),
    record_count: 1, created_at: '2026-12-10T12:00:00+08:00', nonce,
  };
  const canon = JSON.stringify(Object.fromEntries(Object.entries(fields).sort(([a],[b])=>a.localeCompare(b))));
  const signature = createHmac('sha256',key).update(canon).digest('hex');
  return { file, manifest:{...fields,signature} };
}
function importPair(signed, content) {
  const form = new FormData();
  form.append('export_file',new File([content],signed.file,{type:'text/csv'}));
  form.append('manifest',new File([JSON.stringify(signed.manifest)],signed.file+'.manifest.json',{type:'application/json'}));
  return admin('/api/admin/imports',form);
}
test('signed imports update shared records, reject tampering, and prevent replay', async () => {
  const content = 'StudentNo,Name,Term,Assessed,Paid,Balance,LastPaymentDate\n2023-59928,"Morales, Rhea",1S 2026-2027,1200.00,1200.00,0.00,2026-12-10\n';
  const signed=signedExport(content,'0123456789abcdef0123456789abcdef');
  const bad=await json(importPair(signed,content.replace('0.00,2026','2.00,2026')));
  assert.equal(bad.status,'quarantined');
  assert.match(bad.reason,/digest/i);
  const good=await json(importPair(signed,content));
  assert.equal(good.status,'archived',JSON.stringify(good));
  assert.equal(good.accepted,1);
  assert.equal((await json(student('/api/me/clearance'))).offices.find((row)=>row.office==='accounting').status,'CLEARED');
  assert.match((await json(importPair(signed,content))).reason,/already been processed/i);
});

test('reports mask student IDs and logout revokes sessions', async () => {
  for (const format of ['csv', 'json', 'xml']) {
    const response = await admin('/api/reports?format=' + format);
    assert.equal(response.status, 200);
    const report=await response.text();
    assert.ok(report.includes('••••-928'));
    assert.ok(!report.includes('2023-59928'));
  }
  assert.equal((await student('/api/session', undefined,'DELETE')).status,204);
  assert.equal((await student('/api/me/clearance')).status,401);
});

test('Pages access is origin-scoped and uses separate partitioned sessions', async () => {
  const preflight = await runtime.dispatchFetch(origin + '/api/login', {
    method: 'OPTIONS', headers: { Origin: pagesOrigin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), pagesOrigin);
  assert.equal(preflight.headers.get('Access-Control-Allow-Credentials'), 'true');
  const login = await runtime.dispatchFetch(origin + '/api/login', {
    method: 'POST', headers: { Origin: pagesOrigin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ email: 'affairs@project.test', password: testPassword }),
  });
  assert.equal(login.status, 200);
  const header = login.headers.get('Set-Cookie');
  assert.match(header, /^__Host-dnsc-pages-session=/);
  assert.match(header, /; Secure; HttpOnly; SameSite=None; Partitioned/);
  const cookie = header.split(';')[0];
  const session = await runtime.dispatchFetch(origin + '/api/session', { headers: { Origin: pagesOrigin, Cookie: cookie } });
  assert.equal((await session.json()).user.role, 'staff');
  const denied = await runtime.dispatchFetch(origin + '/api/login', {
    method: 'POST', headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ email: 'affairs@project.test', password: testPassword }),
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), null);
});

test('login sheet provisions missing course accounts and preserves existing passwords', async () => {
  const path = '/api/admin/accounts/course-logins';
  const slots = ['student', 'cleared', 'affairs', 'library', 'cashier', 'records'];
  const generate = () => Object.fromEntries(slots.map((slot) => [slot, randomBytes(24).toString('hex')]));
  const passwords = generate();
  assert.equal((await stranger(path, { passwords })).status, 401);
  assert.equal((await staff(path, { passwords })).status, 403);
  assert.equal((await admin(path, { passwords: { library: passwords.library } })).status, 400);
  const response = await admin(path, { passwords });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const result = await response.json();
  assert.deepEqual(result.matched, { 'library@example.test': 'library', 'cashier@example.test': 'cashier', 'records@example.test': 'records' });
  assert.equal(result.accounts.length, 7);
  assert.equal(result.accounts.filter(({ role }) => role === 'admin').length, 1);
  assert.ok(result.accounts.every((account) => Object.keys(account).length === 4));
  const library = client();
  assert.equal((await logIn(library, 'library@example.test', passwords.library)).status, 200);
  assert.equal((await json(library('/api/session'))).user.office, 'library');
  assert.equal((await logIn(student, 'student@project.test')).status, 200);
  assert.deepEqual(await json(admin(path, { passwords })), result);
  assert.deepEqual((await json(admin(path, { passwords: generate() }))).matched, {});
  assert.equal((await logIn(library, 'library@example.test', passwords.library)).status, 200);
});

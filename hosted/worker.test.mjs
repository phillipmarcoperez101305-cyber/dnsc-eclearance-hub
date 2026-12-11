import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';

const origin = 'https://hub.example.test';
let runtime;
before(async () => {
  runtime = new Miniflare({
    modules: true, scriptPath: 'dist/server/index.js',
    d1Databases: { DB: 'dnsctest' }, bindings: { HUB_SLIP_KEY: 'test-only-signing-key-for-dnsc-slips' },
    compatibilityDate: '2025-10-01',
  });
  const db = await runtime.getD1Database('DB');
  const statements = (await readFile('drizzle/0000_demo.sql', 'utf8')).split('--> statement-breakpoint');
  await db.batch(statements.map((sql) => db.prepare(sql.trim())));
});
after(async () => { await runtime?.dispose(); });

function client() {
  const cookies = new Map();
  return async (path, data, method = data === undefined ? 'GET' : 'POST') => {
    const headers = new Headers({ Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') });
    if (method !== 'GET') headers.set('Origin', origin);
    if (data !== undefined) headers.set('Content-Type', 'application/json');
    const response = await runtime.dispatchFetch(origin + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
    for (const line of response.headers.getSetCookie()) {
      const [key, value] = line.split(';')[0].split('=');
      if (value) cookies.set(key, value);
      else cookies.delete(key);
    }
    return response;
  };
}
const join = (call, account) => call('/api/demo', { account });
const data = async (res) => (await res).json();

test('public guest bootstrap and authorization', async () => {
  const call = client();
  assert.equal((await call('/')).status, 200);
  assert.equal((await data(call('/api/config'))).hosted_demo, true);
  assert.equal((await data(call('/api/programs'))).groups.flatMap((entry) => entry.programs).length, 29);
  assert.equal((await call('/api/me/clearance')).status, 401);
  assert.equal((await join(call, 'student')).status, 200);
  assert.equal((await call('/api/admin/overview')).status, 403);
  assert.equal((await data(call('/api/me/clearance'))).overall, 'HOLD');
});

test('requests and decisions persist across role switches and stay isolated', async () => {
  const call = client();
  const visitor = client();
  await join(call, 'student');
  await join(visitor, 'staff');
  assert.equal((await call('/api/me/requests', { office: 'student-affairs', note: 'Demo review' })).status, 201);
  assert.equal((await call('/api/me/requests', { office: 'student-affairs' })).status, 409);
  assert.equal((await call('/api/session', undefined, 'DELETE')).status, 204);
  assert.equal((await data(call('/api/session'))).user, null);
  await join(call, 'staff');
  const queue = '/api/staff/queue';
  assert.equal((await data(call(queue))).students.find((row) => row.id === '2023-59928').note, 'Demo review');
  assert.equal((await data(visitor(queue))).students.find((row) => row.id === '2023-59928').note, null);
  const decision = '/api/staff/students/2023-59928/decision';
  assert.equal((await call(decision, { status: 'CLEARED', reason: 'Reviewed' }, 'PUT')).status, 200);
  await join(call, 'student');
  assert.equal((await data(call('/api/me/clearance'))).offices.find((row) => row.office === 'student-affairs').status, 'CLEARED');
});

test('QR slips verify anonymously and are revoked when clearance changes', async () => {
  const call = client();
  await join(call, 'cleared');
  const slip = await data(call('/api/me/slips', {}));
  assert.match(slip.token, /^[\w-]{16}\.[\w-]{43}$/);
  assert.ok(slip.qr.startsWith('data:image/svg+xml;base64,'));
  const anonymous = client();
  assert.equal((await data(anonymous('/api/slips/verify', { token: slip.token }))).valid, true);
  const last = slip.token.at(-1) === 'A' ? 'B' : 'A';
  assert.equal((await anonymous('/api/slips/verify', { token: slip.token.slice(0, -1) + last })).status, 404);
  await join(call, 'staff');
  assert.equal((await call('/api/staff/students/2023-75691/affairs', { memberships: '', unreturned: 1 }, 'PUT')).status, 200);
  assert.equal((await anonymous('/api/slips/verify', { token: slip.token })).status, 410);
});

test('Registrar reports mask identifiers and show authentic rejection counts', async () => {
  const call = client();
  await join(call, 'admin');
  assert.equal((await data(call('/api/admin/rejects'))).records.length, 10);
  for (const format of ['csv', 'json', 'xml']) {
    const response = await call('/api/reports?format=' + format);
    assert.equal(response.status, 200);
    const report = await response.text();
    assert.ok(report.includes('••••-928'));
    assert.ok(!report.includes('2023-59928'));
  }
});

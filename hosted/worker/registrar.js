import catalog from './programs.json';

const programs = new Set([
  'Bachelor of Science in Agriculture',
  ...catalog.groups.flatMap((group) => group.programs.map(([, , name]) => name)),
]);

export async function fetchRegistrar(url, key, get = fetch) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || !key) {
    throw new Error('Configure an HTTPS Registrar API URL and service key.');
  }
  const roster = new Map();
  for (let page = 1; page <= 50; page++) {
    endpoint.searchParams.set('page', page);
    endpoint.searchParams.set('size', 20);
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await get(endpoint, { headers: { 'X-API-Key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(4000), redirect: 'error' });
      } catch { throw new Error('The Registrar API could not respond.'); }
      if (![429, 502, 503, 504].includes(response.status) || attempt === 2) break;
      const seconds = Number(response.headers.get('Retry-After') || 1);
      await new Promise((resolve) => setTimeout(resolve, Math.min(Number.isFinite(seconds) ? seconds * 1000 : 1000, 2000)));
    }
    if (!response.ok) throw new Error(`Registrar API returned HTTP ${response.status}.`);
    let payload;
    try { payload = await response.json(); } catch { throw new Error('Registrar API returned invalid JSON.'); }
    if (!payload || !Array.isArray(payload.data) || payload.data.length > 20 || payload.page !== page || payload.size !== 20
      || !Number.isInteger(payload.total) || typeof payload.has_next !== 'boolean') throw new Error('Registrar API returned invalid pagination.');
    for (const row of payload.data) {
      if (!row || !/^\d{4}-\d{5}$/.test(row.student_id) || !programs.has(row.program_name)
          || !['ENROLLED','LOA','INACTIVE'].includes(row.status) || !Number.isInteger(row.year_level) || row.year_level < 1 || row.year_level > 6
          || ![row.first_name,row.last_name].every((name) => typeof name === 'string' && name.trim().length > 0 && name.length <= 60)
          || typeof row.middle_initial !== 'string' || !/^[A-Z]?$/.test(row.middle_initial)
          || typeof row.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)
          || roster.has(row.student_id)) throw new Error('Registrar API returned an invalid or duplicate record.');
      const name = [row.first_name, row.middle_initial ? row.middle_initial + '.' : null, row.last_name].filter(Boolean).join(' ');
      roster.set(row.student_id, { id: row.student_id, name, program: row.program_name, year: row.year_level,
        email: row.email, active: row.status === 'ENROLLED' });
    }
    if (!payload.has_next) {
      if (!roster.size || roster.size !== payload.total) throw new Error('Registrar API did not return the complete roster.');
      return [...roster.values()].filter((student) => student.active);
    }
  }
  throw new Error('Registrar API exceeded its paging limit.');
}

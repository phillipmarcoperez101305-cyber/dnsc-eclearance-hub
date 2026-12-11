import { SaxesParser } from 'saxes';
import { parse } from 'csv-parse/browser/esm/sync';
import programs from './programs.json';
import { equalSecret } from './accounts.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const accountingFields = ['StudentNo', 'Name', 'Term', 'Assessed', 'Paid', 'Balance', 'LastPaymentDate'];
const libraryFields = ['name', 'studentNo', 'program', 'yearLevel', 'email', 'lastBorrowed', 'unreturnedBooks', 'unpaidFines'];
const manifestFields = ['file', 'source', 'sha256', 'record_count', 'created_at', 'nonce', 'signature'];
const programsByCode = new Map(programs.groups.flatMap((group) => group.programs.map(([, code, name]) => [code.toUpperCase(), name])));
programsByCode.set('BSA', 'Bachelor of Science in Agriculture');
programsByCode.set('BSED-MATH', 'Bachelor of Secondary Education major in Mathematics');
const cents = (value) => {
  if (!/^(?:\d{1,9}|\d{1,3}(?:,\d{3}){1,2})(?:\.\d{1,2})?$/.test(value)) throw new Error();
  const [whole, fraction = ''] = value.replaceAll(',', '').split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
};
const sameFields = (actual, required) => actual.length === required.length && actual.every((name) => required.includes(name)) && new Set(actual).size === actual.length;
const validDay = (day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const hex = (bytes) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
function csvRows(text) {
  const [header, ...rows] = parse(text, { bom: true, skip_empty_lines: true, relax_column_count: true });
  if (!header || !sameFields(header, accountingFields)) throw new Error('Invalid Accounting CSV headers.');
  return rows.map((row) => row.length === header.length ? Object.fromEntries(header.map((field, i) => [field, row[i].trim()])) : null);
}
function xmlRows(text, exported) {
  const parser = new SaxesParser();
  const rows = [];
  let depth = 0, row, field, value, bad = false;
  parser.on('doctype', () => { throw new Error('Document types and external XML entities are prohibited.'); });
  parser.on('opentag', (tag) => {
    depth++;
    if (depth === 1) {
      if (tag.name !== 'borrowers' || tag.attributes.exported !== exported || !tag.attributes.branch) throw new Error('Invalid Library export root or date.');
    } else if (depth === 2) {
      row = {};
      bad = tag.name !== 'borrower' || !/^LIB-[0-9]+$/.test(tag.attributes.card ?? '');
    } else if (depth === 3) {
      field = tag.name;
      value = '';
      if (!libraryFields.includes(field) || Object.hasOwn(row, field) || Object.keys(tag.attributes).length) bad = true;
    } else bad = true;
  });
  parser.on('text', (text) => {
    if (depth === 3) value += text;
    else if (text.trim()) bad = true;
  });
  parser.on('closetag', () => {
    if (depth === 3 && !bad) row[field] = value.trim();
    if (depth === 2) rows.push(bad || !sameFields(Object.keys(row), libraryFields) ? null : row);
    depth--;
  });
  parser.write(text).close();
  return rows;
}
function mapRows(rows, source, known, term) {
  const library = source === 'library';
  const idField = library ? 'studentNo' : 'StudentNo';
  const identifierCounts = new Map();
  for (const row of rows) if (row?.[idField]) identifierCounts.set(row[idField], (identifierCounts.get(row[idField]) ?? 0) + 1);
  const accepted = [], rejected = [];
  rows.forEach((row, index) => {
    const issue = [];
    let status = 'CLEARED', reason = '';
    if (!row) {
      rejected.push({ row_number: index + (library ? 1 : 2), reason: 'Unexpected or missing fields.' });
      return;
    }
    const id = row[idField];
    if (!/^\d{4}-\d{5}$/.test(id)) issue.push('Invalid student ID.');
    else if (!known.has(id)) issue.push('Student is not in the active Registrar roster.');
    if (identifierCounts.get(id) > 1) issue.push('Duplicate student ID.');
    if (library) {
      if (!/^[\p{L}.'’ -]+, [\p{L}.'’ -]+$/u.test(row.name)) issue.push('Invalid Library name format.');
      const program = programsByCode.get(row.program.toUpperCase());
      if (!program) issue.push('Unknown Library program code.');
      else if (known.has(id) && program !== known.get(id).program) issue.push('Library program differs from the Registrar record.');
      if (!/^[1-6]$/.test(row.yearLevel) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) issue.push('Invalid Library year or email.');
      const [mm, dd, yyyy] = row.lastBorrowed.split('/');
      if (!validDay(`${yyyy}-${mm}-${dd}`)) issue.push('Invalid Library borrowing date.');
      if (!/^\d{1,3}$/.test(row.unreturnedBooks)) issue.push('Invalid book count.');
      let fine;
      try { fine = cents(row.unpaidFines); } catch { issue.push('Invalid nonnegative Library fine.'); }
      const unreturned = Number(row.unreturnedBooks);
      if (fine || unreturned) status = 'HOLD';
      reason = status === 'HOLD' ? `Unreturned books: ${unreturned}. Library fines: ₱${(fine / 100).toFixed(2)}.` : 'Books returned and fines settled.';
    } else {
      if (!/^[\p{L}.'’ -]+, [\p{L}.'’ -]+$/u.test(row.Name)) issue.push('Invalid Accounting name format.');
      if (row.Term !== term) issue.push('Accounting record is for a different term.');
      if (row.LastPaymentDate && !validDay(row.LastPaymentDate)) issue.push('Invalid last payment date.');
      try {
        const [assessed, paid, balance] = [row.Assessed, row.Paid, row.Balance].map(cents);
        if (assessed - paid !== balance) issue.push('Assessed minus paid does not equal balance.');
        status = balance ? 'HOLD' : 'CLEARED';
        reason = balance ? `Outstanding balance: ₱${(balance / 100).toFixed(2)}.` : 'No outstanding balance.';
      } catch { issue.push('Invalid nonnegative Accounting amount.'); }
    }
    if (issue.length) rejected.push({ row_number: index + (library ? 1 : 2), reason: issue.join(' ') });
    else accepted.push({ id, status, reason });
  });
  return { accepted, rejected };
}

export async function validatePair(file, raw, manifestText, secret, starter, known, term) {
  let manifest;
  try { manifest = JSON.parse(manifestText); } catch { throw new Error('The manifest is not valid JSON.'); }
  if (!manifest || !sameFields(Object.keys(manifest), manifestFields)) throw new Error('Unexpected manifest fields.');
  const { source, nonce, sha256, record_count, created_at, signature } = manifest;
  const stem = source === 'accounting' ? 'accounting_balances' : source === 'library' ? 'library_export' : '';
  const extension = source === 'accounting' ? 'csv' : 'xml';
  const exported = typeof created_at === 'string' ? created_at.slice(0,10) : '';
  if (!stem || !validDay(exported) || Number.isNaN(Date.parse(created_at)) || Date.parse(created_at) > Date.now()
      || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(sha256) || !/^[a-f0-9]{64}$/.test(signature)
      || file !== manifest.file || file !== `${stem}_${exported}.${extension}`
      || !Number.isInteger(record_count) || record_count < 1 || record_count > 2000) throw new Error('The manifest metadata is invalid.');
  const hash = hex(await crypto.subtle.digest('SHA-256', raw));
  if (!equalSecret(hash, sha256)) throw new Error('File digest does not match the signed manifest.');
  const unsigned = JSON.stringify(Object.fromEntries(Object.keys(manifest).filter((key) => key !== 'signature').sort().map((key) => [key, manifest[key]])));
  const trustedStarter = starter.some((entry) => Object.keys(manifest).every((key) => entry[key] === manifest[key]));
  if (!trustedStarter) {
    if (!secret) throw new Error('The course import signing key is not configured.');
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const actual = hex(await crypto.subtle.sign('HMAC', key, encoder.encode(unsigned)));
    if (!equalSecret(actual, signature)) throw new Error('Manifest HMAC signature does not match.');
  }
  const text = decoder.decode(raw);
  const rows = source === 'accounting' ? csvRows(text) : xmlRows(text, exported);
  if (rows.length !== record_count) throw new Error('The record count does not match the signed manifest.');
  return { source, nonce, hash, exported, ...mapRows(rows, source, known, term) };
}

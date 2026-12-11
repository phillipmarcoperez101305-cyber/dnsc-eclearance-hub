const encoder = new TextEncoder();
const emailPattern = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9.-]+\.[a-z]{2,}$/;
export const sharedSpace = 'it312-clearance';
export const sessionName = '__Host-dnsc-course-session';

export function accountEmail(value, fail) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 154 || !emailPattern.test(email)) fail(400, 'Enter a valid email address.');
  return email;
}

export function accountPassword(value, fail, minimum = 12) {
  if (typeof value !== 'string' || value.length < minimum || value.length > 256) fail(400, `Enter a password with ${minimum} to 256 characters.`);
  return value;
}

export async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bytes = await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100000,
  }, key, 256);
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

export function equalSecret(left, right) {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let different = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) different |= a[i] ^ (b[i] ?? 0);
  return different === 0;
}

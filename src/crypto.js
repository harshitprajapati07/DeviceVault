// Standard Web Crypto API (PBKDF2-SHA256 + AES-256-GCM) — zero custom crypto
export const PBKDF2_ITERATIONS = 310000;
const REC_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  const clean = String(b64 || '').replace(/^data:[^;]+;base64,/, '');
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function randomBytes(n = 32) {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export function generateUuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = bytesToHex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function generateRecoveryKey() {
  const b = randomBytes(24);
  let raw = '';
  for (let i = 0; i < 24; i++) raw += REC_ALPHABET[b[i] % REC_ALPHABET.length];
  return raw.match(/.{1,4}/g).join('-');
}

export function normalizeRecoveryKey(input) {
  return String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function deriveAesKey(secret, saltBytes, iterations = PBKDF2_ITERATIONS) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(String(secret)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function importRawAesKey(rawBytes) {
  return crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// Output format: [IV(12) | CIPHERTEXT+TAG]
export async function encryptAesGcm(plainBytes, cryptoKey) {
  const iv = randomBytes(12);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, plainBytes));
  const out = new Uint8Array(12 + cipher.length);
  out.set(iv, 0);
  out.set(cipher, 12);
  return out;
}

export async function decryptAesGcm(blobBytes, cryptoKey) {
  if (!(blobBytes instanceof Uint8Array) || blobBytes.length < 28) {
    throw new Error('Encrypted data is corrupted.');
  }
  const iv = blobBytes.subarray(0, 12);
  const data = blobBytes.subarray(12);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, data));
}

export async function wrapSecretBytes(rawSecretBytes, passphrase) {
  const salt = randomBytes(32);
  const kek = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
  const wrapped = await encryptAesGcm(rawSecretBytes, kek);
  return {
    salt: bytesToBase64(salt),
    iterations: PBKDF2_ITERATIONS,
    wrapped: bytesToBase64(wrapped),
  };
}

export async function unwrapSecretBytes(box, passphrase) {
  const salt = base64ToBytes(box.salt);
  const kek = await deriveAesKey(passphrase, salt, box.iterations || PBKDF2_ITERATIONS);
  return decryptAesGcm(base64ToBytes(box.wrapped), kek);
}

export async function encryptWithPassword(plainBytes, password) {
  const salt = randomBytes(32);
  const key = await deriveAesKey(password, salt, PBKDF2_ITERATIONS);
  const data = await encryptAesGcm(plainBytes, key);
  return {
    salt: bytesToBase64(salt),
    iterations: PBKDF2_ITERATIONS,
    data: bytesToBase64(data),
  };
}

export async function decryptWithPassword(envelope, password) {
  const salt = base64ToBytes(envelope.salt);
  const key = await deriveAesKey(password, salt, envelope.iterations || PBKDF2_ITERATIONS);
  return decryptAesGcm(base64ToBytes(envelope.data), key);
}

// Magic-byte validation (never trust declared MIME or extension)
export function detectFileType(buf) {
  if (!(buf instanceof Uint8Array) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: '.jpg' };
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return { mime: 'image/png', ext: '.png' };
  const ascii = (start, end) => String.fromCharCode(...buf.subarray(start, end));
  const h6 = ascii(0, 6);
  if (h6 === 'GIF87a' || h6 === 'GIF89a') return { mime: 'image/gif', ext: '.gif' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', ext: '.webp' };
  if (ascii(0, 5) === '%PDF-') return { mime: 'application/pdf', ext: '.pdf' };
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12).toLowerCase();
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return { mime: 'image/heic', ext: '.heic' };
    if (['mif1', 'msf1', 'heif'].includes(brand)) return { mime: 'image/heif', ext: '.heif' };
  }
  return null;
}

// Local timezone safe date helpers (fixes India IST -1 day & 29-31 month-end skip)
export function formatLocalDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseLocalDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return { y, m, d, dt };
}

export function addMonthsClamped(dateStr, months) {
  const p = parseLocalDate(dateStr);
  if (!p) return '';
  const total = (p.m - 1) + Number(months || 0);
  const ty = p.y + Math.floor(total / 12);
  const tm = ((total % 12) + 12) % 12;
  const lastDay = new Date(ty, tm + 1, 0).getDate();
  const td = Math.min(p.d, lastDay);
  return `${ty}-${String(tm + 1).padStart(2, '0')}-${String(td).padStart(2, '0')}`;
}

export function daysUntilLocal(dateStr) {
  const p = parseLocalDate(dateStr);
  if (!p) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((p.dt - today) / 86400000);
}

export function calcEmi(principal, annualRate, months) {
  const p = Number(principal) || 0;
  const n = Math.floor(Number(months) || 0);
  if (p <= 0 || n <= 0) return 0;
  const r = (Number(annualRate) || 0) / 12 / 100;
  if (r === 0) return Math.round((p / n) * 100) / 100;
  const f = Math.pow(1 + r, n);
  return Math.round(((p * r * f) / (f - 1)) * 100) / 100;
}

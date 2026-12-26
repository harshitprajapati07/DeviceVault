import { CapacitorSQLite, SQLiteConnection } from '@capacitor-community/sqlite';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { NativeBiometric } from '@capgo/capacitor-native-biometric';
import {
  addMonthsClamped,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  calcEmi,
  daysUntilLocal,
  decryptAesGcm,
  decryptWithPassword,
  detectFileType,
  encryptAesGcm,
  encryptWithPassword,
  formatLocalDate,
  generateRecoveryKey,
  generateUuid,
  hexToBytes,
  importRawAesKey,
  normalizeRecoveryKey,
  parseLocalDate,
  randomBytes,
  unwrapSecretBytes,
  wrapSecretBytes,
} from './crypto.js';

const META_FILE = 'vault.meta.json';
const DOCS_DIR = 'docs';
const VIEW_CACHE_DIR = 'view';
const DB_NAME = 'devicevault_enc';
const BIO_SERVER = 'com.devicevault.app.dek';
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_DOC_TYPES = new Set(['Device', 'Bill', 'Warranty', 'Insurance', 'Other']);
const ALLOWED_CATEGORIES = new Set(['Mobile', 'TV', 'Car', 'Bike', 'Laptop', 'Appliance', 'Audio', 'Other']);

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Other',
    brand TEXT DEFAULT '',
    model TEXT DEFAULT '',
    serial_no TEXT DEFAULT '',
    vendor TEXT DEFAULT '',
    purchase_date TEXT DEFAULT '',
    price REAL NOT NULL DEFAULT 0,
    warranty_provider TEXT DEFAULT '',
    warranty_end TEXT DEFAULT '',
    warranty_notes TEXT DEFAULT '',
    insurance_provider TEXT DEFAULT '',
    insurance_policy TEXT DEFAULT '',
    insurance_premium REAL NOT NULL DEFAULT 0,
    insurance_end TEXT DEFAULT '',
    insurance_notes TEXT DEFAULT '',
    has_emi INTEGER NOT NULL DEFAULT 0,
    down_payment REAL NOT NULL DEFAULT 0,
    loan_principal REAL NOT NULL DEFAULT 0,
    interest_rate REAL NOT NULL DEFAULT 0,
    emi_tenure INTEGER NOT NULL DEFAULT 0,
    emi_amount REAL NOT NULL DEFAULT 0,
    emi_start_date TEXT DEFAULT '',
    emi_lender TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );`,
  `CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER NOT NULL,
    doc_type TEXT NOT NULL DEFAULT 'Other',
    filename TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
  );`,
  `CREATE TABLE IF NOT EXISTS emi_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id INTEGER NOT NULL,
    installment_no INTEGER NOT NULL,
    amount REAL NOT NULL,
    paid_date TEXT NOT NULL,
    note TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
  );`,
];

const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
};
const validDate = (v) => (parseLocalDate(str(v, 10)) ? str(v, 10) : '');

function parseDevicePayload(body) {
  const name = str(body.name, 150);
  if (!name) throw new Error('Device name is required.');
  const category = ALLOWED_CATEGORIES.has(body.category) ? body.category : 'Other';
  const price = num(body.price);
  const hasEmi = body.has_emi === true || body.has_emi === 'true' || body.has_emi === 1 ? 1 : 0;
  const downPayment = hasEmi ? num(body.down_payment) : 0;
  const rawLoan = hasEmi ? num(body.loan_principal) : 0;
  const loanPrincipal = hasEmi ? (rawLoan > 0 ? rawLoan : Math.max(0, price - downPayment)) : 0;
  const interestRate = hasEmi ? num(body.interest_rate) : 0;
  const emiTenure = hasEmi ? Math.floor(num(body.emi_tenure)) : 0;
  const rawEmi = hasEmi ? num(body.emi_amount) : 0;
  const emiAmount = hasEmi ? (rawEmi > 0 ? rawEmi : calcEmi(loanPrincipal, interestRate, emiTenure)) : 0;

  return {
    name, category,
    brand: str(body.brand, 100),
    model: str(body.model, 100),
    serial_no: str(body.serial_no, 100),
    vendor: str(body.vendor, 150),
    purchase_date: validDate(body.purchase_date),
    price,
    warranty_provider: str(body.warranty_provider, 150),
    warranty_end: validDate(body.warranty_end),
    warranty_notes: str(body.warranty_notes, 1000),
    insurance_provider: str(body.insurance_provider, 150),
    insurance_policy: str(body.insurance_policy, 100),
    insurance_premium: num(body.insurance_premium),
    insurance_end: validDate(body.insurance_end),
    insurance_notes: str(body.insurance_notes, 1000),
    has_emi: hasEmi,
    down_payment: downPayment,
    loan_principal: loanPrincipal,
    interest_rate: interestRate,
    emi_tenure: emiTenure,
    emi_amount: emiAmount,
    emi_start_date: hasEmi ? validDate(body.emi_start_date) : '',
    emi_lender: hasEmi ? str(body.emi_lender, 150) : '',
    notes: str(body.notes, 2000),
  };
}

export class MobileVault {
  constructor() {
    this.sqlite = new SQLiteConnection(CapacitorSQLite);
    this.db = null;
    this.dekBytes = null;
    this.dekKey = null;
    this.meta = null;
  }

  async ensureDirs() {
    try { await Filesystem.mkdir({ path: DOCS_DIR, directory: Directory.Data, recursive: true }); } catch {}
  }

  async clearViewCache() {
    try { await Filesystem.rmdir({ path: VIEW_CACHE_DIR, directory: Directory.Cache, recursive: true }); } catch {}
  }

  async readMeta() {
    try {
      const r = await Filesystem.readFile({ path: META_FILE, directory: Directory.Data, encoding: Encoding.UTF8 });
      this.meta = JSON.parse(String(r.data));
      return this.meta;
    } catch {
      return null;
    }
  }

  async writeMeta(meta) {
    this.meta = meta;
    await Filesystem.writeFile({
      path: META_FILE,
      directory: Directory.Data,
      data: JSON.stringify(meta),
      encoding: Encoding.UTF8,
    });
  }

  async isBiometricAvailable() {
    try {
      const r = await NativeBiometric.isAvailable({ useFallback: false });
      return Boolean(r?.isAvailable && r?.strongBiometryIsAvailable !== false);
    } catch {
      return false;
    }
  }

  async getStatus() {
    const meta = await this.readMeta();
    const bioAvailable = await this.isBiometricAvailable();
    return {
      initialized: Boolean(meta),
      unlocked: Boolean(this.db && this.dekKey),
      bioAvailable,
      bioEnabled: Boolean(meta?.bioEnabled && bioAvailable),
      autoLockMinutes: meta?.autoLockMinutes ?? 2,
    };
  }

  requireUnlocked() {
    if (!this.db || !this.dekKey) throw new Error('Vault is locked.');
  }

  async openSqlCipher(dekHex, isSetup = false) {
    const stored = await CapacitorSQLite.isSecretStored();
    if (isSetup || !stored.result) {
      await CapacitorSQLite.setEncryptionSecret({ passphrase: dekHex });
    }
    const isConn = await this.sqlite.isConnection(DB_NAME, false);
    if (isConn.result) {
      this.db = await this.sqlite.retrieveConnection(DB_NAME, false);
    } else {
      this.db = await this.sqlite.createConnection(DB_NAME, true, 'secret', 1, false);
    }
    await this.db.open();
    await this.db.execute('PRAGMA foreign_keys = ON;');
    for (const stmt of SCHEMA_STATEMENTS) await this.db.execute(stmt);
  }

  async activateDek(dekRaw, isSetup = false) {
    this.dekBytes = new Uint8Array(dekRaw);
    this.dekKey = await importRawAesKey(this.dekBytes);
    await this.openSqlCipher(bytesToHex(this.dekBytes), isSetup);
  }

  async setup(pin, autoLockMinutes = 2, enableBio = false) {
    if (await this.readMeta()) throw new Error('Vault is already set up.');
    if (!/^\d{6}$/.test(String(pin || ''))) throw new Error('PIN must be exactly 6 digits.');
    await this.ensureDirs();
    await this.clearViewCache();

    const dek = randomBytes(32);
    const recoveryKey = generateRecoveryKey();
    let bioEnabled = false;
    if (enableBio && (await this.isBiometricAvailable())) {
      await NativeBiometric.setCredentials({
        server: BIO_SERVER,
        username: 'dek',
        password: bytesToHex(dek),
      });
      bioEnabled = true;
    }

    const meta = {
      version: 1,
      pinBox: await wrapSecretBytes(dek, pin),
      recoveryBox: await wrapSecretBytes(dek, normalizeRecoveryKey(recoveryKey)),
      bioEnabled,
      autoLockMinutes: Number(autoLockMinutes) || 2,
      failedAttempts: 0,
      lockoutUntil: 0,
    };
    await this.activateDek(dek, true);
    dek.fill(0);
    await this.writeMeta(meta);
    return { recoveryKey, bioEnabled };
  }

  async unlockWithPin(pin) {
    const meta = await this.readMeta();
    if (!meta) throw new Error('Vault is not initialized.');
    const now = Date.now();
    if (meta.lockoutUntil && now < meta.lockoutUntil) {
      const secs = Math.ceil((meta.lockoutUntil - now) / 1000);
      throw new Error(`Too many wrong PINs. Wait ${secs}s.`);
    }
    let dek;
    try {
      dek = await unwrapSecretBytes(meta.pinBox, String(pin || ''));
    } catch {
      meta.failedAttempts = (meta.failedAttempts || 0) + 1;
      if (meta.failedAttempts >= 5) {
        const waitSec = Math.min(300, 30 * Math.pow(2, meta.failedAttempts - 5));
        meta.lockoutUntil = now + waitSec * 1000;
      }
      await this.writeMeta(meta);
      throw new Error(`Wrong PIN (${meta.failedAttempts} failed).`);
    }
    meta.failedAttempts = 0;
    meta.lockoutUntil = 0;
    await this.writeMeta(meta);
    await this.activateDek(dek, false);
    dek.fill(0);
    return this.getStatus();
  }

  async unlockWithBiometric() {
    const meta = await this.readMeta();
    if (!meta?.bioEnabled) throw new Error('Fingerprint unlock is disabled.');
    await NativeBiometric.verifyIdentity({
      title: 'Unlock Device Vault',
      subtitle: 'Use your fingerprint',
      negativeButtonText: 'Use PIN',
      useFallback: false,
      maxAttempts: 3,
    });
    const creds = await NativeBiometric.getCredentials({ server: BIO_SERVER });
    const dek = hexToBytes(creds.password);
    await this.activateDek(dek, false);
    dek.fill(0);
    meta.failedAttempts = 0;
    meta.lockoutUntil = 0;
    await this.writeMeta(meta);
    return this.getStatus();
  }

  async setBiometricEnabled(enabled) {
    this.requireUnlocked();
    const meta = await this.readMeta();
    if (enabled) {
      if (!(await this.isBiometricAvailable())) throw new Error('No strong fingerprint enrolled on this phone.');
      await NativeBiometric.verifyIdentity({ title: 'Enable Fingerprint Unlock', negativeButtonText: 'Cancel', useFallback: false });
      await NativeBiometric.setCredentials({ server: BIO_SERVER, username: 'dek', password: bytesToHex(this.dekBytes) });
      meta.bioEnabled = true;
    } else {
      try { await NativeBiometric.deleteCredentials({ server: BIO_SERVER }); } catch {}
      meta.bioEnabled = false;
    }
    await this.writeMeta(meta);
    return { bioEnabled: meta.bioEnabled };
  }

  async resetWithRecovery(recoveryKey, newPin) {
    const meta = await this.readMeta();
    if (!meta) throw new Error('Vault is not initialized.');
    if (!/^\d{6}$/.test(String(newPin || ''))) throw new Error('PIN must be exactly 6 digits.');
    let dek;
    try {
      dek = await unwrapSecretBytes(meta.recoveryBox, normalizeRecoveryKey(recoveryKey));
    } catch {
      throw new Error('Invalid recovery key.');
    }
    meta.pinBox = await wrapSecretBytes(dek, newPin);
    meta.failedAttempts = 0;
    meta.lockoutUntil = 0;
    await this.writeMeta(meta);
    await this.activateDek(dek, false);
    dek.fill(0);
    return this.getStatus();
  }

  async changePin(currentPin, newPin) {
    const meta = await this.readMeta();
    if (!/^\d{6}$/.test(String(newPin || ''))) throw new Error('New PIN must be exactly 6 digits.');
    let dek;
    try {
      dek = await unwrapSecretBytes(meta.pinBox, String(currentPin || ''));
    } catch {
      throw new Error('Current PIN is wrong.');
    }
    meta.pinBox = await wrapSecretBytes(dek, newPin);
    dek.fill(0);
    await this.writeMeta(meta);
  }

  async regenerateRecoveryKey(currentPin) {
    const meta = await this.readMeta();
    let dek;
    try {
      dek = await unwrapSecretBytes(meta.pinBox, String(currentPin || ''));
    } catch {
      throw new Error('Current PIN is wrong.');
    }
    const recoveryKey = generateRecoveryKey();
    meta.recoveryBox = await wrapSecretBytes(dek, normalizeRecoveryKey(recoveryKey));
    dek.fill(0);
    await this.writeMeta(meta);
    return { recoveryKey };
  }

  async setAutoLock(minutes) {
    const meta = await this.readMeta();
    const allowed = [0, 1, 2, 5, 10, 15];
    meta.autoLockMinutes = allowed.includes(Number(minutes)) ? Number(minutes) : 2;
    await this.writeMeta(meta);
    return meta.autoLockMinutes;
  }

  async lock() {
    if (this.db) {
      try { await this.db.close(); } catch {}
      try { await this.sqlite.closeConnection(DB_NAME, false); } catch {}
      this.db = null;
    }
    if (this.dekBytes) { this.dekBytes.fill(0); this.dekBytes = null; }
    this.dekKey = null;
    await this.clearViewCache();
  }

  async listAll() {
    this.requireUnlocked();
    const devRes = await this.db.query('SELECT * FROM devices ORDER BY updated_at DESC, id DESC');
    const docRes = await this.db.query('SELECT * FROM documents ORDER BY id DESC');
    const payRes = await this.db.query('SELECT * FROM emi_payments ORDER BY installment_no ASC, id ASC');

    const docsByDev = new Map();
    for (const f of docRes.values || []) {
      if (!docsByDev.has(f.device_id)) docsByDev.set(f.device_id, []);
      docsByDev.get(f.device_id).push(f);
    }
    const paysByDev = new Map();
    for (const p of payRes.values || []) {
      if (!paysByDev.has(p.device_id)) paysByDev.set(p.device_id, []);
      paysByDev.get(p.device_id).push(p);
    }

    const devices = (devRes.values || []).map((device) => {
      const documents = docsByDev.get(device.id) || [];
      const payments = paysByDev.get(device.id) || [];
      const emiPaidCount = payments.length;
      const emiPaidTotal = Math.round(payments.reduce((s, p) => s + Number(p.amount || 0), 0) * 100) / 100;
      const hasEmi = Boolean(device.has_emi);
      const emiTotalPayable = hasEmi ? Math.round(Number(device.emi_amount || 0) * Number(device.emi_tenure || 0) * 100) / 100 : 0;
      const emiPendingCount = hasEmi ? Math.max(0, Number(device.emi_tenure || 0) - emiPaidCount) : 0;
      const emiPendingAmount = hasEmi ? Math.max(0, Math.round((emiTotalPayable - emiPaidTotal) * 100) / 100) : 0;
      // Local timezone safe + month-end clamped (29/30/31 safe)
      const nextEmiDate = hasEmi && device.emi_start_date && emiPendingCount > 0
        ? addMonthsClamped(device.emi_start_date, emiPaidCount)
        : '';

      return {
        ...device,
        has_emi: hasEmi,
        documents,
        payments,
        warranty_days_left: daysUntilLocal(device.warranty_end),
        insurance_days_left: daysUntilLocal(device.insurance_end),
        next_emi_date: nextEmiDate,
        next_emi_days_left: daysUntilLocal(nextEmiDate),
        emi_paid_count: emiPaidCount,
        emi_paid_total: emiPaidTotal,
        emi_total_payable: emiTotalPayable,
        emi_pending_count: emiPendingCount,
        emi_pending_amount: emiPendingAmount,
      };
    });

    const summary = {
      count: devices.length,
      total_cost: Math.round(devices.reduce((s, d) => s + Number(d.price || 0), 0) * 100) / 100,
      pending_emi: Math.round(devices.reduce((s, d) => s + Number(d.emi_pending_amount || 0), 0) * 100) / 100,
      expiring_soon: devices.filter((d) =>
        (d.warranty_days_left !== null && d.warranty_days_left >= 0 && d.warranty_days_left <= 30) ||
        (d.insurance_days_left !== null && d.insurance_days_left >= 0 && d.insurance_days_left <= 30)
      ).length,
      expired: devices.filter((d) =>
        (d.warranty_days_left !== null && d.warranty_days_left < 0) ||
        (d.insurance_days_left !== null && d.insurance_days_left < 0)
      ).length,
    };
    return { devices, summary };
  }

  async createDevice(body) {
    this.requireUnlocked();
    const d = parseDevicePayload(body);
    const cols = Object.keys(d);
    const res = await this.db.run(
      `INSERT INTO devices (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      cols.map((k) => d[k])
    );
    const newId = res.changes?.lastId;
    const initialPaid = Math.floor(num(body.initial_paid_emis));
    if (d.has_emi && initialPaid > 0 && d.emi_amount > 0 && newId) {
      const cap = Math.min(initialPaid, d.emi_tenure || initialPaid);
      const baseDate = d.emi_start_date || formatLocalDate();
      for (let i = 0; i < cap; i++) {
        await this.db.run(
          'INSERT INTO emi_payments (device_id, installment_no, amount, paid_date, note) VALUES (?, ?, ?, ?, ?)',
          [newId, i + 1, d.emi_amount, addMonthsClamped(baseDate, i), 'Prior payment']
        );
      }
    }
    return newId;
  }

  async updateDevice(id, body) {
    this.requireUnlocked();
    const d = parseDevicePayload(body);
    const cols = Object.keys(d);
    await this.db.run(
      `UPDATE devices SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`,
      [...cols.map((k) => d[k]), Number(id)]
    );
  }

  async deleteDevice(id) {
    this.requireUnlocked();
    const docs = await this.db.query('SELECT filename FROM documents WHERE device_id = ?', [Number(id)]);
    await this.db.run('DELETE FROM devices WHERE id = ?', [Number(id)]);
    for (const f of docs.values || []) await this.deleteDocFile(f.filename);
  }

  async deleteDocFile(filename) {
    const safe = String(filename || '').split('/').pop().split('\\').pop();
    if (!safe) return;
    try { await Filesystem.deleteFile({ path: `${DOCS_DIR}/${safe}`, directory: Directory.Data }); } catch {}
  }

  async addDocument(deviceId, docType, originalName, rawBytes) {
    this.requireUnlocked();
    if (!(rawBytes instanceof Uint8Array) || rawBytes.length === 0) throw new Error('File is empty.');
    if (rawBytes.length > MAX_FILE_BYTES) throw new Error('File exceeds 10 MB limit.');
    const detected = detectFileType(rawBytes);
    if (!detected) throw new Error('Invalid file content. Only real JPEG, PNG, GIF, WebP, HEIC, or PDF allowed.');

    await this.ensureDirs();
    const encName = `${generateUuid()}.enc`;
    const encBytes = await encryptAesGcm(rawBytes, this.dekKey);
    await Filesystem.writeFile({
      path: `${DOCS_DIR}/${encName}`,
      directory: Directory.Data,
      data: bytesToBase64(encBytes),
    });

    const safeType = ALLOWED_DOC_TYPES.has(docType) ? docType : 'Other';
    const safeName = str(String(originalName || `file${detected.ext}`).split('/').pop(), 200);
    await this.db.run(
      'INSERT INTO documents (device_id, doc_type, filename, original_name, mime_type, size) VALUES (?, ?, ?, ?, ?, ?)',
      [Number(deviceId), safeType, encName, safeName, detected.mime, rawBytes.length]
    );
    await this.db.run("UPDATE devices SET updated_at = datetime('now') WHERE id = ?", [Number(deviceId)]);
  }

  async getDocumentBytes(docId) {
    this.requireUnlocked();
    const res = await this.db.query('SELECT * FROM documents WHERE id = ?', [Number(docId)]);
    const doc = res.values?.[0];
    if (!doc) throw new Error('Document not found.');
    const file = await Filesystem.readFile({ path: `${DOCS_DIR}/${doc.filename}`, directory: Directory.Data });
    const plain = await decryptAesGcm(base64ToBytes(file.data), this.dekKey);
    return { bytes: plain, mimeType: doc.mime_type, originalName: doc.original_name, docType: doc.doc_type };
  }

  async writeTempViewFile(docId) {
    const doc = await this.getDocumentBytes(docId);
    await Filesystem.mkdir({ path: VIEW_CACHE_DIR, directory: Directory.Cache, recursive: true });
    const safeName = doc.originalName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'document';
    const rel = `${VIEW_CACHE_DIR}/${safeName}`;
    await Filesystem.writeFile({
      path: rel,
      directory: Directory.Cache,
      data: bytesToBase64(doc.bytes),
    });
    const uri = await Filesystem.getUri({ path: rel, directory: Directory.Cache });
    return { uri: uri.uri, originalName: doc.originalName };
  }

  async deleteDocument(docId) {
    this.requireUnlocked();
    const res = await this.db.query('SELECT * FROM documents WHERE id = ?', [Number(docId)]);
    const doc = res.values?.[0];
    if (!doc) throw new Error('Document not found.');
    await this.db.run('DELETE FROM documents WHERE id = ?', [doc.id]);
    await this.deleteDocFile(doc.filename);
    await this.db.run("UPDATE devices SET updated_at = datetime('now') WHERE id = ?", [doc.device_id]);
  }

  async addPayment(deviceId, body) {
    this.requireUnlocked();
    const devRes = await this.db.query('SELECT * FROM devices WHERE id = ?', [Number(deviceId)]);
    const dev = devRes.values?.[0];
    if (!dev || !dev.has_emi) throw new Error('EMI is not enabled for this device.');
    const amount = num(body.amount) || Number(dev.emi_amount || 0);
    if (amount <= 0) throw new Error('Amount must be greater than 0.');
    const paidDate = validDate(body.paid_date) || formatLocalDate();
    const lastRes = await this.db.query('SELECT COALESCE(MAX(installment_no), 0) AS n FROM emi_payments WHERE device_id = ?', [dev.id]);
    const nextNo = Number(lastRes.values?.[0]?.n || 0) + 1;
    await this.db.run(
      'INSERT INTO emi_payments (device_id, installment_no, amount, paid_date, note) VALUES (?, ?, ?, ?, ?)',
      [dev.id, nextNo, amount, paidDate, str(body.note, 200)]
    );
    await this.db.run("UPDATE devices SET updated_at = datetime('now') WHERE id = ?", [dev.id]);
  }

  async deletePayment(payId) {
    this.requireUnlocked();
    const res = await this.db.query('SELECT * FROM emi_payments WHERE id = ?', [Number(payId)]);
    const pay = res.values?.[0];
    if (!pay) throw new Error('Payment not found.');
    await this.db.run('DELETE FROM emi_payments WHERE id = ?', [pay.id]);
    await this.db.run("UPDATE devices SET updated_at = datetime('now') WHERE id = ?", [pay.device_id]);
  }

  async exportBackup(backupPassword) {
    this.requireUnlocked();
    if (String(backupPassword || '').length < 8) throw new Error('Backup password must be at least 8 characters.');

    const devices = (await this.db.query('SELECT * FROM devices ORDER BY id ASC')).values || [];
    const documents = (await this.db.query('SELECT * FROM documents ORDER BY id ASC')).values || [];
    const payments = (await this.db.query('SELECT * FROM emi_payments ORDER BY id ASC')).values || [];

    const files = {};
    for (const doc of documents) {
      try {
        const f = await Filesystem.readFile({ path: `${DOCS_DIR}/${doc.filename}`, directory: Directory.Data });
        const plain = await decryptAesGcm(base64ToBytes(f.data), this.dekKey);
        files[doc.filename] = bytesToBase64(plain);
      } catch {}
    }

    const payloadBytes = new TextEncoder().encode(
      JSON.stringify({ app: 'DeviceVault', version: 1, exportedAt: formatLocalDate(), devices, documents, payments, files })
    );
    const enc = await encryptWithPassword(payloadBytes, backupPassword);
    const archiveText = JSON.stringify({ format: 'DVBACKUP', version: 1, ...enc });
    const fileName = `DeviceVault-${formatLocalDate()}.dvbackup`;
    await Filesystem.mkdir({ path: VIEW_CACHE_DIR, directory: Directory.Cache, recursive: true });
    await Filesystem.writeFile({
      path: `${VIEW_CACHE_DIR}/${fileName}`,
      directory: Directory.Cache,
      data: archiveText,
      encoding: Encoding.UTF8,
    });
    const uri = await Filesystem.getUri({ path: `${VIEW_CACHE_DIR}/${fileName}`, directory: Directory.Cache });
    return { uri: uri.uri, fileName, documents: Object.keys(files).length };
  }

  async restoreBackup(archiveText, backupPassword) {
    this.requireUnlocked();
    let env;
    try { env = JSON.parse(archiveText); } catch { throw new Error('Invalid backup file.'); }
    if (env?.format !== 'DVBACKUP' || !env.salt || !env.data) throw new Error('Unrecognized backup format.');

    let parsed;
    try {
      const plain = await decryptWithPassword(env, backupPassword);
      parsed = JSON.parse(new TextDecoder().decode(plain));
    } catch {
      throw new Error('Wrong backup password or corrupted file.');
    }
    if (parsed?.app !== 'DeviceVault' || !Array.isArray(parsed.devices)) {
      throw new Error('Backup payload check failed.');
    }

    // Validate all documents before replacing live data
    for (const doc of parsed.documents || []) {
      const b64 = parsed.files?.[doc.filename];
      if (!b64) continue;
      if (!detectFileType(base64ToBytes(b64))) throw new Error('Backup contains an invalid document.');
    }

    // Clear old documents & DB rows, re-encrypt under current DEK
    const oldDocs = (await this.db.query('SELECT filename FROM documents')).values || [];
    await this.db.execute('DELETE FROM emi_payments; DELETE FROM documents; DELETE FROM devices;');
    for (const d of oldDocs) await this.deleteDocFile(d.filename);

    await this.ensureDirs();
    const idMap = new Map();
    const cols = [
      'name', 'category', 'brand', 'model', 'serial_no', 'vendor', 'purchase_date', 'price',
      'warranty_provider', 'warranty_end', 'warranty_notes', 'insurance_provider', 'insurance_policy',
      'insurance_premium', 'insurance_end', 'insurance_notes', 'has_emi', 'down_payment',
      'loan_principal', 'interest_rate', 'emi_tenure', 'emi_amount', 'emi_start_date', 'emi_lender', 'notes',
    ];
    for (const d of parsed.devices) {
      const r = await this.db.run(
        `INSERT INTO devices (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        cols.map((k) => d[k] ?? (k === 'price' || k === 'has_emi' ? 0 : ''))
      );
      idMap.set(d.id, r.changes?.lastId);
    }
    for (const p of parsed.payments || []) {
      const newId = idMap.get(p.device_id);
      if (!newId) continue;
      await this.db.run(
        'INSERT INTO emi_payments (device_id, installment_no, amount, paid_date, note) VALUES (?, ?, ?, ?, ?)',
        [newId, p.installment_no, p.amount, p.paid_date, p.note || '']
      );
    }
    let restoredDocs = 0;
    for (const doc of parsed.documents || []) {
      const newId = idMap.get(doc.device_id);
      const b64 = parsed.files?.[doc.filename];
      if (!newId || !b64) continue;
      const raw = base64ToBytes(b64);
      const detected = detectFileType(raw);
      if (!detected) continue;
      const encName = `${generateUuid()}.enc`;
      const enc = await encryptAesGcm(raw, this.dekKey);
      await Filesystem.writeFile({ path: `${DOCS_DIR}/${encName}`, directory: Directory.Data, data: bytesToBase64(enc) });
      await this.db.run(
        'INSERT INTO documents (device_id, doc_type, filename, original_name, mime_type, size) VALUES (?, ?, ?, ?, ?, ?)',
        [newId, ALLOWED_DOC_TYPES.has(doc.doc_type) ? doc.doc_type : 'Other', encName, str(doc.original_name, 200), detected.mime, raw.length]
      );
      restoredDocs++;
    }
    return { devices: parsed.devices.length, documents: restoredDocs };
  }
}

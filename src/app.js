import { App } from '@capacitor/app';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Share } from '@capacitor/share';
import { FilePicker } from '@capawesome/capacitor-file-picker';
import { base64ToBytes, calcEmi, formatLocalDate } from './crypto.js';
import { MobileVault } from './vault.js';

const vault = new MobileVault();
const state = {
  devices: [],
  summary: {},
  selectedId: null,
  activeTab: 'Dashboard',
  pendingDocs: [], // { docType, name, bytes }
  blobUrls: new Map(),
  lightboxDocId: null,
  autoLockMinutes: 2,
  bioAvailable: false,
  bioEnabled: false,
  suspendBackgroundLock: false,
  idleTimer: null,
};

const CAT_ICON = {
  Mobile: '📱', TV: '📺', Car: '🚗', Bike: '🏍️',
  Laptop: '💻', Appliance: '🧊', Audio: '🎧', Other: '📦',
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Number(n) || 0);

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2800);
}

function revokeAllBlobs() {
  for (const url of state.blobUrls.values()) URL.revokeObjectURL(url);
  state.blobUrls.clear();
}

async function getDocUrl(docId) {
  if (state.blobUrls.has(docId)) return state.blobUrls.get(docId);
  const { bytes, mimeType } = await vault.getDocumentBytes(docId);
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  state.blobUrls.set(docId, url);
  return url;
}

async function hydrateImages(root = document) {
  for (const img of root.querySelectorAll('img[data-doc-id]')) {
    try {
      const url = await getDocUrl(Number(img.dataset.docId));
      if (img.isConnected) img.src = url;
    } catch {}
  }
}

function resetIdleTimer() {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = null;
  if ($('appShell').classList.contains('hidden') || !state.autoLockMinutes) return;
  state.idleTimer = setTimeout(() => lockApp('Auto-locked'), state.autoLockMinutes * 60 * 1000);
}

async function withExternalDialog(fn) {
  state.suspendBackgroundLock = true;
  try { return await fn(); }
  finally { setTimeout(() => { state.suspendBackgroundLock = false; }, 400); }
}

function humanLeft(days) {
  if (days < 0) return `${Math.abs(days)}d ago`;
  if (days === 0) return 'today';
  if (days >= 60) return `${Math.round(days / 30)} months left`;
  return `${days} day${days === 1 ? '' : 's'} left`;
}

function cardStatus(d) {
  const checks = [];
  if (d.warranty_days_left !== null) checks.push({ label: 'Warranty', days: d.warranty_days_left });
  if (d.insurance_days_left !== null) checks.push({ label: 'Insurance', days: d.insurance_days_left });
  if (d.has_emi && d.emi_pending_count > 0 && d.next_emi_days_left !== null) {
    checks.push({ label: 'EMI due', days: d.next_emi_days_left, emi: true });
  }
  const urgent = checks.sort((a, b) => a.days - b.days)[0];
  let tone = 'safe', badge = '✓ Safe', pct = 100;
  let text = d.has_emi && d.emi_pending_count > 0
    ? `EMI: ${money(d.emi_pending_amount)} left (${d.emi_paid_count}/${d.emi_tenure})`
    : 'Protected';

  if (urgent) {
    if (urgent.days < 0) {
      tone = 'expired'; badge = '✕ Expired'; pct = 100;
      text = urgent.emi ? `EMI overdue ${Math.abs(urgent.days)}d` : `${urgent.label} expired ${humanLeft(urgent.days)}`;
    } else if (urgent.days <= 30) {
      tone = 'action'; badge = '! Action'; pct = Math.max(12, Math.round((urgent.days / 30) * 100));
      text = urgent.emi ? `EMI due in ${urgent.days}d (${money(d.emi_amount)})` : `${urgent.label}: ${humanLeft(urgent.days)}`;
    } else {
      text = `${urgent.label}: ${humanLeft(urgent.days)}`;
      pct = d.has_emi && d.emi_tenure > 0
        ? Math.min(100, Math.round((d.emi_paid_count / d.emi_tenure) * 100))
        : Math.min(100, Math.max(20, Math.round((urgent.days / 365) * 100)));
    }
  } else if (d.has_emi && d.emi_tenure > 0) {
    pct = Math.min(100, Math.round((d.emi_paid_count / d.emi_tenure) * 100));
  }
  return { tone, badge, text, pct };
}

function showAuthView(view) {
  $('authScreen').classList.remove('hidden');
  $('appShell').classList.add('hidden');
  $('authError').classList.add('hidden');
  ['setupForm', 'recoveryDisplay', 'unlockForm', 'resetForm'].forEach((id) => $(id).classList.add('hidden'));
  $(view).classList.remove('hidden');
  if (view === 'unlockForm') $('bioUnlockBtn').classList.toggle('hidden', !state.bioEnabled);
}

function showAuthError(msg) {
  $('authError').textContent = msg;
  $('authError').classList.remove('hidden');
}

async function enterApp() {
  const s = await vault.getStatus();
  state.bioAvailable = s.bioAvailable;
  state.bioEnabled = s.bioEnabled;
  state.autoLockMinutes = s.autoLockMinutes;
  $('bioToggle').checked = s.bioEnabled;
  $('bioToggle').disabled = !s.bioAvailable;
  $('autoLockSelect').value = String(s.autoLockMinutes);
  $('authScreen').classList.add('hidden');
  $('appShell').classList.remove('hidden');
  switchTab(state.activeTab || 'Dashboard');
  resetIdleTimer();
  await loadDevices();
}

async function lockApp(msg) {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  setSidebarOpen(false);
  revokeAllBlobs();
  await vault.lock();
  state.devices = [];
  state.summary = {};
  state.selectedId = null;
  $('detailModal').classList.add('hidden');
  $('lightbox').classList.add('hidden');
  $('deviceList').innerHTML = '';
  $('receiptsGrid').innerHTML = '';
  $('unlockPin').value = '';
  showAuthView('unlockForm');
  if (msg) toast(msg);
}

const THEME_KEY = 'dv_theme';
const systemThemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

function getThemePref() {
  const v = localStorage.getItem(THEME_KEY);
  return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
}

function applyTheme(pref = getThemePref()) {
  const resolved = pref === 'system' ? (systemThemeQuery.matches ? 'dark' : 'light') : pref;
  document.documentElement.setAttribute('data-theme', resolved);
  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeChoice === pref);
  });
  const statusEl = $('themeStatus');
  if (statusEl) {
    statusEl.textContent = pref === 'system'
      ? `Following phone setting (currently ${resolved})`
      : `Using ${resolved} theme`;
  }
}

function setThemePref(pref) {
  localStorage.setItem(THEME_KEY, pref);
  applyTheme(pref);
}

systemThemeQuery.addEventListener('change', () => {
  if (getThemePref() === 'system') applyTheme('system');
});
applyTheme();

function setSidebarOpen(open) {
  const sb = $('sidebar');
  const bd = $('sidebarBackdrop');
  const btn = $('menuBtn');
  if (!sb || !bd) return;
  sb.classList.toggle('open', open);
  sb.setAttribute('aria-hidden', String(!open));
  bd.classList.toggle('hidden', !open);
  if (btn) btn.setAttribute('aria-expanded', String(open));
}

function isSidebarOpen() {
  return $('sidebar')?.classList.contains('open');
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  ['Dashboard', 'Add', 'Receipts', 'Settings'].forEach((t) => $('tab' + t).classList.toggle('hidden', t !== tab));
  $('headerTitle').textContent = tab === 'Dashboard' ? 'Device Vault' : tab === 'Add' ? 'Add Item' : tab;
  setSidebarOpen(false);
  if (tab === 'Receipts') renderReceipts();
}

async function loadDevices() {
  const data = await vault.listAll();
  state.devices = data.devices;
  state.summary = data.summary;
  renderDashboard();
  if (state.activeTab === 'Receipts') renderReceipts();
  if (state.selectedId) {
    const fresh = state.devices.find((d) => d.id === state.selectedId);
    if (fresh) renderDetail(fresh);
    else $('detailModal').classList.add('hidden');
  }
}

function renderDashboard() {
  const s = state.summary;
  $('heroTotal').textContent = money(s.total_cost);
  const actionCount = (s.expiring_soon || 0) + (s.expired || 0);
  $('kpiRow').innerHTML = `
    <div class="kpi-chip"><span>Items</span><strong>${s.count || 0}</strong></div>
    <div class="kpi-chip"><span>Pending EMI</span><strong>${money(s.pending_emi)}</strong></div>
    <div class="kpi-chip"><span>Action</span><strong>${actionCount}</strong></div>
  `;

  const q = $('searchInput').value.trim().toLowerCase();
  const cat = $('categoryFilter').value;
  const st = $('statusFilter').value;

  const list = state.devices.filter((d) => {
    if (cat && d.category !== cat) return false;
    const cs = cardStatus(d);
    if (st === 'action' && cs.tone === 'safe') return false;
    if (st === 'safe' && cs.tone !== 'safe') return false;
    if (st === 'emi' && !(d.has_emi && d.emi_pending_count > 0)) return false;
    if (q) {
      const hay = `${d.name} ${d.brand} ${d.model} ${d.category} ${d.vendor} ${d.serial_no} ${d.insurance_policy}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!list.length) {
    $('deviceList').innerHTML = `<div class="empty">No items yet. Tap <strong>Add Item</strong> below to track a device, bill, warranty, insurance & EMI.</div>`;
    return;
  }

  $('deviceList').innerHTML = list.map((d) => {
    const cover = d.documents.find((f) => f.mime_type.startsWith('image/') && f.doc_type === 'Device')
      || d.documents.find((f) => f.mime_type.startsWith('image/'));
    const cs = cardStatus(d);
    const sub = [d.brand, d.model || d.category].filter(Boolean).join(' ') || d.category;
    return `
      <article class="item-card" data-open="${d.id}">
        <div class="item-thumb">
          ${cover ? `<img data-doc-id="${cover.id}" alt="${esc(d.name)}" />` : (CAT_ICON[d.category] || '📦')}
        </div>
        <div class="item-content">
          <div class="item-top">
            <div style="min-width:0">
              <div class="item-name">${esc(d.name)}</div>
              <div class="item-sub">${esc(sub)}</div>
            </div>
            <div class="item-cost">${money(d.price)}</div>
          </div>
          <div class="bar bar-${cs.tone}"><span style="width:${cs.pct}%"></span></div>
          <div class="item-bottom">
            <span class="item-status-text">${esc(cs.text)}</span>
            <span class="pill pill-${cs.tone}">${cs.badge}</span>
          </div>
        </div>
      </article>
    `;
  }).join('');
  hydrateImages($('deviceList'));
}

function renderReceipts() {
  const all = [];
  for (const d of state.devices) for (const f of d.documents) all.push({ ...f, deviceName: d.name, deviceId: d.id });
  if (!all.length) {
    $('receiptsGrid').innerHTML = `<div class="empty" style="grid-column:1/-1">No bills or policies attached yet.</div>`;
    return;
  }
  $('receiptsGrid').innerHTML = all.map((f) => {
    const isImg = f.mime_type.startsWith('image/');
    return `
      <div class="doc-tile">
        <div class="doc-preview" ${isImg ? `data-lightbox="${f.id}"` : `data-open-pdf="${f.id}"`}>
          ${isImg ? `<img data-doc-id="${f.id}" alt="${esc(f.original_name)}" />` : 'PDF · Open'}
        </div>
        <div class="doc-meta">
          <div class="doc-meta-text" data-open="${f.deviceId}">
            <div class="doc-type">${esc(f.doc_type)}</div>
            <div class="doc-dev">${esc(f.deviceName)}</div>
          </div>
          <button class="doc-del" data-del-doc="${f.id}">×</button>
        </div>
      </div>
    `;
  }).join('');
  hydrateImages($('receiptsGrid'));
}

function renderPendingDocs() {
  $('pendingDocsList').textContent = state.pendingDocs.length
    ? `Ready to encrypt: ${state.pendingDocs.map((p) => `${p.docType} (${p.name})`).join(', ')}`
    : '';
}

function resetForm() {
  const form = $('deviceForm');
  form.reset();
  form.elements.id.value = '';
  form.elements.purchase_date.value = formatLocalDate();
  state.pendingDocs = [];
  renderPendingDocs();
  $('formHeading').textContent = 'Add Item';
  $('cancelEditBtn').classList.add('hidden');
  $('initDocsBox').classList.remove('hidden');
  $('initialPaidWrap').classList.remove('hidden');
  $('emiFields').classList.add('hidden');
}

function openEditForm(d) {
  const form = $('deviceForm');
  form.reset();
  state.pendingDocs = [];
  $('formHeading').textContent = `Edit ${d.name}`;
  $('cancelEditBtn').classList.remove('hidden');
  $('initDocsBox').classList.add('hidden');
  $('initialPaidWrap').classList.add('hidden');
  for (const el of form.elements) {
    if (!el.name || !(el.name in d)) continue;
    if (el.type === 'checkbox') el.checked = Boolean(d[el.name]);
    else el.value = d[el.name] ?? '';
  }
  $('emiFields').classList.toggle('hidden', !form.elements.has_emi.checked);
  $('detailModal').classList.add('hidden');
  switchTab('Add');
}

async function capturePhoto(docType) {
  const photo = await withExternalDialog(() =>
    Camera.getPhoto({
      resultType: CameraResultType.Base64,
      source: CameraSource.Camera,
      quality: 82,
      saveToGallery: false,
      allowEditing: false,
    })
  );
  if (!photo?.base64String) return null;
  const ext = photo.format || 'jpeg';
  return { docType, name: `${docType.toLowerCase()}-${Date.now()}.${ext}`, bytes: base64ToBytes(photo.base64String) };
}

async function pickDocs(docType) {
  const res = await withExternalDialog(() =>
    FilePicker.pickFiles({
      types: ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'application/pdf'],
      readData: true,
    })
  );
  const out = [];
  for (const f of res.files || []) {
    if (!f.data) continue;
    out.push({ docType, name: f.name || 'document', bytes: base64ToBytes(f.data) });
  }
  return out;
}

function statusPill(label, days) {
  if (days === null || days === undefined) return `<span class="pill pill-neutral">${label}: N/A</span>`;
  if (days < 0) return `<span class="pill pill-expired">${label}: ${humanLeft(days)}</span>`;
  if (days <= 30) return `<span class="pill pill-action">${label}: ${humanLeft(days)}</span>`;
  return `<span class="pill pill-safe">${label}: ${humanLeft(days)}</span>`;
}

function renderDetail(d) {
  state.selectedId = d.id;
  $('detailTitle').textContent = d.name;
  $('detailSub').textContent = [d.category, d.brand, d.model, d.serial_no ? `ID: ${d.serial_no}` : ''].filter(Boolean).join(' · ');
  const pct = d.has_emi && d.emi_tenure > 0 ? Math.min(100, Math.round((d.emi_paid_count / d.emi_tenure) * 100)) : 0;

  const docHtml = d.documents.length
    ? `<div class="receipts-grid" style="margin-top:10px">${d.documents.map((f) => {
        const isImg = f.mime_type.startsWith('image/');
        return `
          <div class="doc-tile" style="box-shadow:none;border:1px solid var(--line)">
            <div class="doc-preview" style="height:88px" ${isImg ? `data-lightbox="${f.id}"` : `data-open-pdf="${f.id}"`}>
              ${isImg ? `<img data-doc-id="${f.id}" alt="${esc(f.original_name)}" />` : 'PDF · Open'}
            </div>
            <div class="doc-meta">
              <div class="doc-meta-text"><div class="doc-type">${esc(f.doc_type)}</div><div class="doc-dev">${esc(f.original_name)}</div></div>
              <button class="doc-del" data-del-doc="${f.id}">×</button>
            </div>
          </div>
        `;
      }).join('')}</div>`
    : `<p class="muted small" style="margin:8px 0 0">No encrypted docs yet.</p>`;

  const payRows = d.payments.map((p) => `
    <tr><td>#${p.installment_no}</td><td>${esc(p.paid_date)}</td><td>${money(p.amount)}</td>
    <td><button class="doc-del" data-del-pay="${p.id}">×</button></td></tr>
  `).join('');

  $('detailBody').innerHTML = `
    <div class="sub-card">
      <h3>Purchase & Cost</h3>
      <div class="kv">
        <span>Cost</span><strong>${money(d.price)}</strong>
        <span>Date</span><span>${esc(d.purchase_date || '—')}</span>
        <span>Vendor</span><span>${esc(d.vendor || '—')}</span>
        <span>Serial / Reg</span><span>${esc(d.serial_no || '—')}</span>
      </div>
    </div>

    <div class="sub-card">
      <h3>Warranty & Insurance</h3>
      <div class="kv">
        <span>Warranty</span><span>${statusPill('Warranty', d.warranty_days_left)}</span>
        <span>End / Prov.</span><span>${esc(d.warranty_end || '—')} ${d.warranty_provider ? `· ${esc(d.warranty_provider)}` : ''}</span>
        <span>Insurance</span><span>${statusPill('Insurance', d.insurance_days_left)}</span>
        <span>Policy</span><span>${esc(d.insurance_provider || '—')} ${d.insurance_policy ? `#${esc(d.insurance_policy)}` : ''}</span>
        <span>Premium / End</span><span>${money(d.insurance_premium)} · ${esc(d.insurance_end || '—')}</span>
      </div>
    </div>

    ${d.has_emi ? `
      <div class="sub-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
          <h3 style="margin:0">EMI Tracker</h3>
          <strong>${d.emi_pending_count > 0 ? `${money(d.emi_pending_amount)} left` : 'Paid Off ✓'}</strong>
        </div>
        <div class="bar bar-safe" style="margin:8px 0"><span style="width:${pct}%"></span></div>
        <div class="kv">
          <span>Down / Loan</span><span>${money(d.down_payment)} / ${money(d.loan_principal)} @ ${d.interest_rate}%</span>
          <span>Monthly</span><span>${money(d.emi_amount)} × ${d.emi_tenure} mo</span>
          <span>Paid</span><span>${d.emi_paid_count}/${d.emi_tenure} (${money(d.emi_paid_total)})</span>
          <span>Next Due</span><span>${d.emi_pending_count > 0 ? esc(d.next_emi_date || '—') : 'Done'}</span>
        </div>
        ${d.emi_pending_count > 0 ? `
          <form id="payForm" class="pay-form">
            <label>Amount (₹)<input name="amount" type="number" inputmode="decimal" min="1" step="0.01" value="${d.emi_amount}" required /></label>
            <label>Date<input name="paid_date" type="date" value="${formatLocalDate()}" required /></label>
            <input name="note" placeholder="Note (UPI / Auto-debit)" class="span-2" />
            <button type="submit" class="btn btn-primary btn-sm span-2">Pay EMI #${d.emi_paid_count + 1}</button>
          </form>
        ` : ''}
        ${d.payments.length ? `<table class="pay-table"><thead><tr><th>#</th><th>Date</th><th>Amount</th><th></th></tr></thead><tbody>${payRows}</tbody></table>` : ''}
      </div>
    ` : ''}

    <div class="sub-card">
      <div class="section-head" style="flex-wrap:wrap;gap:6px">
        <h3 style="margin:0">Documents (${d.documents.length})</h3>
        <select id="uploadDocType" style="width:auto;min-height:36px;padding:4px 8px;font-size:0.8rem">
          <option>Bill</option><option>Device</option><option>Warranty</option><option>Insurance</option><option>Other</option>
        </select>
      </div>
      <div class="row-2" style="margin-top:8px">
        <button type="button" class="btn btn-sm" id="detCamBtn">📷 Camera</button>
        <button type="button" class="btn btn-sm btn-primary" id="detPickBtn">📄 File / PDF</button>
      </div>
      ${docHtml}
    </div>
  `;

  hydrateImages($('detailBody'));

  $('detCamBtn').onclick = async () => {
    try {
      const f = await capturePhoto($('uploadDocType').value);
      if (!f) return;
      await vault.addDocument(d.id, f.docType, f.name, f.bytes);
      toast('Encrypted & saved');
      await loadDevices();
    } catch (err) { toast(err.message); }
  };
  $('detPickBtn').onclick = async () => {
    try {
      const files = await pickDocs($('uploadDocType').value);
      for (const f of files) await vault.addDocument(d.id, f.docType, f.name, f.bytes);
      if (files.length) { toast('Encrypted & saved'); await loadDevices(); }
    } catch (err) { toast(err.message); }
  };

  const pf = $('payForm');
  if (pf) {
    pf.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await vault.addPayment(d.id, {
          amount: pf.elements.amount.value,
          paid_date: pf.elements.paid_date.value,
          note: pf.elements.note.value,
        });
        toast('EMI recorded');
        await loadDevices();
      } catch (err) { toast(err.message); }
    };
  }
  $('detailModal').classList.remove('hidden');
}

async function openDecryptedCopy(docId) {
  const { uri, originalName } = await vault.writeTempViewFile(docId);
  await withExternalDialog(() => Share.share({ title: originalName, url: uri, dialogTitle: `Open ${originalName}` }));
}

// Auth listeners
$('setupForm').onsubmit = async (e) => {
  e.preventDefault();
  const pin = $('setupPin').value;
  if (pin !== $('setupPin2').value) return showAuthError('PINs do not match.');
  try {
    const r = await vault.setup(pin, Number($('setupLockMins').value), $('setupBio').checked);
    $('recoveryCode').textContent = r.recoveryKey;
    showAuthView('recoveryDisplay');
  } catch (err) { showAuthError(err.message); }
};
$('recDoneBtn').onclick = () => enterApp();

$('unlockForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await vault.unlockWithPin($('unlockPin').value);
    $('unlockPin').value = '';
    await enterApp();
  } catch (err) { showAuthError(err.message); }
};

$('bioUnlockBtn').onclick = async () => {
  try {
    await withExternalDialog(() => vault.unlockWithBiometric());
    await enterApp();
  } catch (err) { showAuthError(err.message || 'Fingerprint failed'); }
};

$('showResetBtn').onclick = () => showAuthView('resetForm');
$('backToUnlockBtn').onclick = () => showAuthView('unlockForm');

$('resetForm').onsubmit = async (e) => {
  e.preventDefault();
  if ($('resetPin').value !== $('resetPin2').value) return showAuthError('PINs do not match.');
  try {
    await vault.resetWithRecovery($('resetKey').value, $('resetPin').value);
    toast('PIN reset');
    await enterApp();
  } catch (err) { showAuthError(err.message); }
};

// Sidebar menu & swipe gestures (left-to-right opens, right-to-left closes)
$('menuBtn').onclick = () => setSidebarOpen(!isSidebarOpen());
$('sidebarBackdrop').onclick = () => setSidebarOpen(false);

let swipeStart = null;
document.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 1) return;
  const t = e.touches[0];
  swipeStart = { x: t.clientX, y: t.clientY };
}, { passive: true });
document.addEventListener('touchend', (e) => {
  if (!swipeStart || e.changedTouches.length !== 1) return;
  const t = e.changedTouches[0];
  const dx = t.clientX - swipeStart.x;
  const dy = t.clientY - swipeStart.y;
  const startX = swipeStart.x;
  swipeStart = null;
  if ($('appShell').classList.contains('hidden')) return;
  if (!$('detailModal').classList.contains('hidden') || !$('lightbox').classList.contains('hidden')) return;
  if (Math.abs(dx) < 55 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
  if (dx > 0 && !isSidebarOpen() && startX <= Math.max(48, window.innerWidth * 0.35)) {
    setSidebarOpen(true);
  } else if (dx < 0 && isSidebarOpen()) {
    setSidebarOpen(false);
  }
}, { passive: true });

// Navigation & Forms
document.querySelectorAll('.nav-btn').forEach((b) => {
  b.onclick = () => {
    if (b.dataset.tab === 'Add' && $('deviceForm').elements.id.value) resetForm();
    switchTab(b.dataset.tab);
    resetIdleTimer();
  };
});
document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
  btn.onclick = () => {
    setThemePref(btn.dataset.themeChoice);
    toast(`Theme: ${btn.textContent}`);
  };
});
$('searchInput').oninput = renderDashboard;
$('categoryFilter').onchange = renderDashboard;
$('statusFilter').onchange = renderDashboard;
$('hasEmiToggle').onchange = (e) => $('emiFields').classList.toggle('hidden', !e.target.checked);
$('cancelEditBtn').onclick = () => { resetForm(); switchTab('Dashboard'); };

$('addCamDeviceBtn').onclick = async () => {
  try {
    const f = await capturePhoto('Device');
    if (f) { state.pendingDocs.push(f); renderPendingDocs(); }
  } catch (err) { toast(err.message); }
};
$('addCamBillBtn').onclick = async () => {
  try {
    const f = await capturePhoto('Bill');
    if (f) { state.pendingDocs.push(f); renderPendingDocs(); }
  } catch (err) { toast(err.message); }
};
$('addPickInitBtn').onclick = async () => {
  try {
    const files = await pickDocs('Bill');
    state.pendingDocs.push(...files);
    renderPendingDocs();
  } catch (err) { toast(err.message); }
};

['price', 'down_payment', 'loan_principal', 'interest_rate', 'emi_tenure'].forEach((name) => {
  $('deviceForm').elements[name].addEventListener('input', () => {
    const f = $('deviceForm').elements;
    if (!f.has_emi.checked) return;
    const loan = Number(f.loan_principal.value) || Math.max(0, (Number(f.price.value) || 0) - (Number(f.down_payment.value) || 0));
    const emi = calcEmi(loan, f.interest_rate.value, f.emi_tenure.value);
    if (emi > 0) f.emi_amount.placeholder = `Auto: ₹${emi}`;
  });
});

$('deviceForm').onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const id = form.elements.id.value;
  const payload = Object.fromEntries(new FormData(form).entries());
  payload.has_emi = form.elements.has_emi.checked;
  $('saveDeviceBtn').disabled = true;
  try {
    if (id) {
      await vault.updateDevice(Number(id), payload);
    } else {
      const newId = await vault.createDevice(payload);
      for (const f of state.pendingDocs) await vault.addDocument(newId, f.docType, f.name, f.bytes);
    }
    resetForm();
    toast(id ? 'Item updated' : 'Item saved');
    await loadDevices();
    switchTab('Dashboard');
  } catch (err) {
    toast(err.message);
  } finally {
    $('saveDeviceBtn').disabled = false;
  }
};

// Settings
$('lockNowBtn').onclick = () => lockApp('Locked');
$('autoLockSelect').onchange = async (e) => {
  state.autoLockMinutes = await vault.setAutoLock(Number(e.target.value));
  resetIdleTimer();
  toast('Auto-lock updated');
};
$('bioToggle').onchange = async (e) => {
  try {
    const r = await withExternalDialog(() => vault.setBiometricEnabled(e.target.checked));
    state.bioEnabled = r.bioEnabled;
    toast(r.bioEnabled ? 'Fingerprint enabled' : 'Fingerprint disabled');
  } catch (err) {
    e.target.checked = state.bioEnabled;
    toast(err.message);
  }
};
$('changePinForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await vault.changePin(e.target.elements.cur.value, e.target.elements.next.value);
    e.target.reset();
    toast('PIN updated');
  } catch (err) { toast(err.message); }
};
$('regenRecForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { recoveryKey } = await vault.regenerateRecoveryKey(e.target.elements.cur.value);
    e.target.reset();
    $('recoveryCode').textContent = recoveryKey;
    showAuthView('recoveryDisplay');
  } catch (err) { toast(err.message); }
};
$('exportBackupBtn').onclick = async () => {
  try {
    const r = await vault.exportBackup($('backupPw').value);
    await withExternalDialog(() => Share.share({ title: r.fileName, url: r.uri, dialogTitle: 'Save Encrypted Backup' }));
    toast(`Backup ready (${r.documents} docs)`);
  } catch (err) { toast(err.message); }
};
$('restoreBackupBtn').onclick = async () => {
  const pw = $('backupPw').value;
  if (pw.length < 8) return toast('Enter backup password (min 8 chars)');
  if (!confirm('Replace current vault data with backup?')) return;
  try {
    const res = await withExternalDialog(() => FilePicker.pickFiles({ limit: 1, readData: true }));
    const file = res.files?.[0];
    if (!file?.data) return;
    const text = new TextDecoder().decode(base64ToBytes(file.data));
    const r = await vault.restoreBackup(text, pw);
    revokeAllBlobs();
    toast(`Restored ${r.devices} item(s), ${r.documents} doc(s)`);
    await loadDevices();
  } catch (err) { toast(err.message); }
};

// Detail & Lightbox
$('editDeviceBtn').onclick = () => {
  const d = state.devices.find((x) => x.id === state.selectedId);
  if (d) openEditForm(d);
};
$('deleteDeviceBtn').onclick = async () => {
  const d = state.devices.find((x) => x.id === state.selectedId);
  if (!d || !confirm(`Delete "${d.name}" and all encrypted docs?`)) return;
  await vault.deleteDevice(d.id);
  revokeAllBlobs();
  $('detailModal').classList.add('hidden');
  state.selectedId = null;
  toast('Deleted');
  await loadDevices();
};
$('lightboxShareBtn').onclick = async () => {
  if (!state.lightboxDocId) return;
  try { await openDecryptedCopy(state.lightboxDocId); }
  catch (err) { toast(err.message); }
};

document.addEventListener('click', async (e) => {
  resetIdleTimer();
  const closeId = e.target.closest('[data-close]')?.dataset.close;
  if (closeId) {
    $(closeId).classList.add('hidden');
    if (closeId === 'detailModal') state.selectedId = null;
    if (closeId === 'lightbox') { $('lightboxImg').src = ''; state.lightboxDocId = null; }
    return;
  }
  const delDoc = e.target.closest('[data-del-doc]')?.dataset.delDoc;
  if (delDoc && confirm('Delete document permanently?')) {
    await vault.deleteDocument(Number(delDoc));
    const url = state.blobUrls.get(Number(delDoc));
    if (url) { URL.revokeObjectURL(url); state.blobUrls.delete(Number(delDoc)); }
    toast('Deleted');
    await loadDevices();
    return;
  }
  const delPay = e.target.closest('[data-del-pay]')?.dataset.delPay;
  if (delPay && confirm('Undo EMI payment?')) {
    await vault.deletePayment(Number(delPay));
    toast('Payment removed');
    await loadDevices();
    return;
  }
  const lbId = e.target.closest('[data-lightbox]')?.dataset.lightbox;
  if (lbId) {
    try {
      state.lightboxDocId = Number(lbId);
      $('lightboxImg').src = await getDocUrl(state.lightboxDocId);
      $('lightbox').classList.remove('hidden');
    } catch (err) { toast(err.message); }
    return;
  }
  const pdfId = e.target.closest('[data-open-pdf]')?.dataset.openPdf;
  if (pdfId) {
    try { await openDecryptedCopy(Number(pdfId)); }
    catch (err) { toast(err.message); }
    return;
  }
  const openId = e.target.closest('[data-open]')?.dataset.open;
  if (openId) {
    const d = state.devices.find((x) => x.id === Number(openId));
    if (d) renderDetail(d);
  }
});

// Android Hardware Back Button
App.addListener('backButton', () => {
  if (isSidebarOpen()) {
    setSidebarOpen(false);
    return;
  }
  if (!$('lightbox').classList.contains('hidden')) {
    $('lightbox').classList.add('hidden');
    $('lightboxImg').src = '';
    state.lightboxDocId = null;
    return;
  }
  if (!$('detailModal').classList.contains('hidden')) {
    $('detailModal').classList.add('hidden');
    state.selectedId = null;
    return;
  }
  if (!$('appShell').classList.contains('hidden') && state.activeTab !== 'Dashboard') {
    switchTab('Dashboard');
    return;
  }
  App.minimizeApp();
});

// Lock when app moves to background (except during camera/picker/biometric/share)
App.addListener('appStateChange', ({ isActive }) => {
  if (!isActive && !state.suspendBackgroundLock && !$('appShell').classList.contains('hidden')) {
    lockApp();
  }
});

(async function init() {
  applyTheme();
  resetForm();
  await vault.clearViewCache();
  const s = await vault.getStatus();
  state.bioAvailable = s.bioAvailable;
  state.bioEnabled = s.bioEnabled;
  state.autoLockMinutes = s.autoLockMinutes;
  if (!s.initialized) {
    $('setupBioWrap').classList.toggle('hidden', !s.bioAvailable);
    showAuthView('setupForm');
  } else {
    showAuthView('unlockForm');
  }
})();

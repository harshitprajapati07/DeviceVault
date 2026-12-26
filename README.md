# Device Vault (Android)

An **offline-first, encrypted Android app** to track purchased devices (mobile, TV, car, laptop, appliances), bills/receipts, warranty & insurance expiry dates, and pending EMIs.

Built with **Capacitor 7**, **SQLCipher**, and **Web Crypto API (AES-256-GCM)**.

---

## Features

- **Device & Asset Tracking** — Track purchase cost, vendor, purchase date, brand, model, and serial/IMEI/registration number.
- **Warranty & Insurance Alerts** — Countdown badges (`Safe`, `Action` ≤ 30 days, `Expired`) with progress bars and filtering.
- **EMI Tracker** — Automatic monthly EMI calculation, prior-paid count, pending amount, payment history, and undo. Uses **local-time date math** (fixes IST `-1 day` bug) and **month-end clamping** (EMIs starting on 29th–31st never skip months).
- **Encrypted Bills, Photos & PDFs** — Capture via camera (without saving to the public Gallery) or pick images/PDFs. Validated by **real magic bytes** (JPEG, PNG, GIF, WebP, HEIC/HEIF, PDF), encrypted with AES-256-GCM in app-private storage, and viewed via a cleared temp cache.
- **PIN + Fingerprint Lock** — 6-digit PIN with PBKDF2-SHA256 (`310,000` iterations) + failed-attempt cooldown, one-time **Recovery Key**, optional **Android BiometricPrompt** unlock, idle auto-lock, and background auto-lock.
- **Slide-out Navigation & Themes** — Left-edge swipe or `☰` menu drawer for quick navigation, plus **System / Light / Dark** theme selector that follows your phone's display mode automatically.
- **Encrypted Backup & Restore (`.dvbackup`)** — Export and restore your entire database and documents in a single password-protected AES-256-GCM archive.
- **100% Offline** — Zero servers, zero API keys, zero analytics, zero cloud backup, and no `INTERNET` permission in the final APK.

---

## Security Highlights

| Layer | Implementation |
|---|---|
| Network | `INTERNET` & `ACCESS_NETWORK_STATE` removed via `tools:node="remove"` |
| Database | Native **SQLCipher** (AES-256) via `@capacitor-community/sqlite` |
| Documents | **AES-256-GCM** encrypted `.enc` files in app-private `Directory.Data` |
| Key Wrapping | Random 256-bit DEK wrapped via **PBKDF2-SHA256 (310,000 iterations)** under PIN & Recovery Key |
| Biometrics | Android `BiometricPrompt` via `@capgo/capacitor-native-biometric` |
| File Validation | Magic-byte inspection (declared MIME/extension ignored) |
| Cloud Backup | `allowBackup="false"`, `fullBackupContent="false"`, restrictive `dataExtractionRules` |
| Privacy | `FLAG_SECURE` (blocks screenshots & recents preview), WebView cache disabled, strict CSP (`connect-src 'none'`) |

See [SECURITY.md](./SECURITY.md) for details and backup guidance.

---

## Project Structure

```text
DeviceVault-Android/
├── src/
│   ├── app.js          # UI state, tabs, camera/picker, back button, auto-lock
│   ├── vault.js        # SQLCipher DB, encrypted docs, auth, backup/restore
│   └── crypto.js       # Web Crypto AES-256-GCM/PBKDF2, magic-byte & date helpers
├── www/
│   ├── index.html      # Mobile-first shell + strict CSP
│   └── styles.css      # Responsive card UI with safe-area insets
├── android/            # Capacitor Android native project (hardened Manifest/MainActivity)
│   └── keystore.properties.example
├── capacitor.config.json
├── package.json
├── SECURITY.md
└── LICENSE
```

---

## Build From Source

### Prerequisites
- Node.js 20+
- JDK 21
- Android SDK (API 35, Build-Tools 35.0.0, Platform-Tools)

### Steps
```bash
npm install
npm run sync
```

### Release Signing
1. Generate your own keystore (keep it **outside** this repository!):
   ```bash
   keytool -genkeypair -v -keystore device-vault-release.jks -alias devicevault -keyalg RSA -keysize 4096 -validity 10000
   ```
2. Copy `android/keystore.properties.example` to `android/keystore.properties` and fill in your local path and password.
3. Build the signed APK:
   ```bash
   npm run apk
   ```
   Output: `android/app/build/outputs/apk/release/app-release.apk`

### Verify Offline Permissions
```bash
aapt dump permissions android/app/build/outputs/apk/release/app-release.apk
apksigner verify --verbose --print-certs android/app/build/outputs/apk/release/app-release.apk
```

---

## Known Limitations
- Built and verified statically (unit tests, manifest audit, signature check). Test camera, biometric prompt, SQLCipher persistence, PDF viewer, and hardware Back button directly on your target Android device.
- Strong fingerprint hardware is used for biometric unlock; devices without enrolled strong biometrics fall back to the 6-digit PIN.

---

## License
[MIT](./LICENSE)

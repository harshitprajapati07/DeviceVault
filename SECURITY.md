# Security Policy

## Architecture
Device Vault is designed to run **strictly offline**:
- No remote APIs, telemetry, or cloud sync.
- `android.permission.INTERNET` and `android.permission.ACCESS_NETWORK_STATE` are explicitly stripped from the merged Android manifest.
- Android Auto Backup and device-transfer extraction are disabled (`allowBackup="false"`, `dataExtractionRules`).
- Database is encrypted with **SQLCipher** (AES-256).
- Attached bills, images, and PDFs are encrypted individually using **AES-256-GCM** in app-private storage.
- Upload types are verified using file **magic bytes** rather than filename extensions or declared MIME types.
- `FLAG_SECURE` prevents Android screenshots and recent-apps thumbnails from exposing sensitive records.

## What Is Never Committed
- Signing keystores (`*.jks`, `*.keystore`) and `android/keystore.properties`
- Local SDK paths (`android/local.properties`)
- Environment files (`.env*`)
- Encrypted backups (`*.dvbackup`), databases, and personal documents
- Built APK/AAB binaries (publish via **GitHub Releases** instead)

## Updating Safely
Always keep an offline backup of your release keystore (`device-vault-release.jks`) and its credentials. Losing the signing key prevents installing future updates over an existing installation.

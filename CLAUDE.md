# HoloVault handoff

Read PRD.md and README.md. Continue the Android app. Keep the existing package ID, appassets origin, database name, user data and signing identity stable. No web deployment, subscription, cloud upload or paid AI. Do not commit or display secrets, backups or personal collection data.

## Map

- android/java/Main.java loads bundled assets from an isolated HTTPS origin. It handles cold-start unlock, Android insets, message channel, camera, document export, notifications and JobScheduler. Photo.java grants narrow capture access. Prices.java checks watch thresholds without the UI.
- src/main.jsx contains the five destinations and sheets. src/data.js owns Dexie, online catalogue, monetary rules, image crops and local OCR. src/Motion.jsx contains gesture handling, the capture guide and the interactive history chart. src/style.css defines the dark interface, transitions and reduced-motion behaviour. prepare.mjs creates ignored local assets. seed.py refreshes bundled public data manually.
- npm run apk signs and verifies. npm test exercises the offline bundled interface. Use a disposable emulator for platform checks. No real device is required for the automated UI suite.

## Priorities

1. Round-trip end-to-end backup and restore with 100+ real-size photos on a disposable device. Separate photo blobs and thumbnails from hot item queries. Stream encrypted versioned backups instead of whole-vault JSON. Harden all import schemas and support migrations. Preserve original data if import fails.
2. Finish security and lifecycle testing on the target Pixel. Verify biometric cancellation and activity recreation. Add inactivity relock, unsaved-edit protection, and cleanup of camera scratch files immediately after ingestion. Verify Android backup exclusions during device migration.
3. Test alerts with a deterministic fake feed. Background and foreground checks currently keep separate state. Unify crossings, route notification taps to the specific alert, confirm delivery after reboot, and surface last-check errors.
4. Add live camera capture and geometric card detection. Keep the owner in control. Current OCR is generic, match suggestions from OCR are limited to the starter set, grid crops are uniform and authenticity/condition review is manual.
5. Add automatic Australian comparisons only with permitted zero-cost data. Guide price averages alone cannot establish condition, sales counts, fair deals or authenticity.

## Known verification limits

An Android 16 emulator exercised capture, save, reopen, the notification permission prompt and registration of job 17. Headless tests cover navigation, value editing, replica exclusions, persistence, watch creation, page crops, OCR execution and viewport checks. Physical Pixel biometrics, large backups, real market movements and long-running notification delivery still require validation. Check existing behaviour before changing the scope table.

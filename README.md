# HoloVault

A local-first Android collection tracker. See [the product requirements and current scope](PRD.md) and [the engineering handoff](CLAUDE.md).

## Interface update · 0.2

Install over 0.1 with the same signing identity. No data migration is required. The dashboard uses a midnight palette, mint actions and directional price badges. Drag across the chart to inspect saved daily values after two days of history. Swipe down from a sheet header to dismiss it, except in the item editor. The scanner shows a framing guide for the selected layout. Settings → Motion follows the device by default and can disable animation independently.

## Run on Android

Install your signed HoloVault.apk on Android 12 or later. Use a current Android System WebView. The primary target is a Pixel 10 Pro XL. No server, cloud account or paid API is required. A device with a secure lock prompts for authentication at cold launch. This is a hybrid Android APK with bundled React screens and Java platform integration.

- Start with **Scan** for photos, manual entry or a grid page. Frame the binder tightly and skip empty pockets. **Read text** runs English OCR locally. Confirm the name and printing yourself.
- In **Collection**, open a copy to record condition, cost and value. Only owner-accepted copies contribute. Three qualifying sold prices override manual value. Unpriced copies do not count as zero.
- **Market** searches English Pokémon printings. Link a card from its guide or use Match printing online. Guide movement compares seven-day and thirty-day averages among loaded cards. It is neither an Australian sales ranking nor investment advice.
- **Watch card** sets an optional AUD target. Enable daily checks in Settings for Android notifications. Background timing depends on Android network, power and force-stop policy. Foreground refresh updates the inbox independently.
- **Settings → Export backup** writes unencrypted JSON including photos. Protect this file. Uninstalling or clearing app storage erases local data. Restore replaces the current inventory. Only import your own trusted exports.

## Build

Use Node 22.12+ or 24+, npm, JDK 17+, Android SDK platform 36 and build-tools 36.0.0, bash, zip and openssl. Set JAVA_HOME and ANDROID_HOME if outside the macOS Android Studio defaults.

```sh
npm ci
npm run apk
npm test
```

The first build downloads public starter thumbnails and copies the local OCR worker, WASM and English data from npm. UI tests need Google Chrome and use a temporary browser profile. The browser preview is a test harness. Android camera, system prompts, notifications and document export require the APK.

Builds create an ignored signing keystore and password under .local on the first run. Preserve both securely, separate from the repository. Use the same signing key for updates and increment versionCode. Every fresh clone produces a different key unless you restore the private files. Never publish those files. The build verifies the APK signature.

## Privacy and data

Inventory and photos use private WebView IndexedDB on the device. Camera scratch space is private. No advertising, analytics or developer keys. Public lookups disclose search terms, card IDs and IP addresses to their respective services. eBay links open the external browser with the search terms. Keep a device lock enabled. There is no separate database encryption key or automatic cloud sync.

Card catalogue and artwork references via [TCGdex](https://tcgdex.dev/faq), guide averages from Cardmarket via TCGdex, indicative FX via [Frankfurter](https://frankfurter.dev/). Pokémon and its artwork belong to their respective owners. This personal project is unaffiliated. Review third-party terms before redistribution. Package versions and licences are in package-lock.json.

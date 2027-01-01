# HoloVault

A local-first Android collection tracker. See [the product requirements and current scope](PRD.md) and [the engineering handoff](CLAUDE.md).

## What changed in 0.8

Ask Claude can keep its key on your own server instead of on the phone, and a whole stack of cards can be identified in one place.

- **The key on your server.** Settings, Claude, now asks where the key lives. "On your server" means your own Supabase project, the one that holds the optional cloud copy: the phone holds no Anthropic key, you sign in with the same account sync uses, and a function there asks Claude for you. Signing in does not switch cloud sync on and uploads nothing. "On this phone" is 0.7's arrangement and still works.
- **What the server does and does not do.** The function accepts only your signed-in account, does one fixed job (the instructions cannot be changed from the phone), and keeps the monthly budget itself: the most a photo can cost is recorded before Claude is asked and replaced by the real cost afterwards. It stores and logs nothing about the photo or the answer. The photo does pass through it in readable form on the way to Anthropic, which is the difference from the key on the phone, where it goes straight there.
- **Signing out means out.** A session that has been signed out is now refused at once by every cloud function and by photo storage. Before, a copy of its token would have gone on working for up to an hour.
- **Identify many cards.** A new screen, reached from Home and from Collection's Review view, works through every Pokémon card that has a photo and no printing yet. The phone reads them all first, one at a time, for free, and only while the app is open and in front; each card then shows its suggested printing with the reasons, and one tap confirms it. All the certain ones can be confirmed together after one question, and undone until you leave the screen. "Certain" means one printing fits both the name and the number with nothing to check: a number the phone read two ways with nothing else to settle it, or a reading Claude was not highly confident of, is left for you. Where Ask Claude is set up, the cards the phone could not settle can be sent to it after one tap on a statement of how many photos that is and about what they cost, and exactly those photos are sent. Nothing is applied without a tap. A photo that any model has already answered is not sent again, nor is one that may already have been charged without an answer (a lost connection, or the app closed while Claude was reading): the card says so and leaves it to you. That note is stored before a photo leaves, and a photo whose note cannot be stored is not sent. Opening a card while the batch is preparing its photo ends the batch without sending it. Cards you have marked Accepted or Replica, or that have recorded sales, are never in "confirm all".
- **Live-scanned cards match properly.** Drafts from the live scanner are named "Card 1", "Card 2" and so on. Identify card took that for a name you had typed and ruled out the right printing. It is now treated as no name.
- **Android 17.** On Android 17 the Recents view no longer tells an app that it has lost the top position, only that its window has lost the focus, so the scanner's camera would have stayed on there. The app now goes by the focus as well. The camera therefore also pauses while the notification shade is down, on every Android version.
- **Saving photos and reading cards no longer stall.** Inside Android's WebView, Chrome's usual way of turning a picture into a file waits for idle time, and on the Android 17 emulator that time never came: every photo waited four seconds, a nine-pocket binder page took over a minute to save and each card about 35 seconds to read. Photos are now encoded at once, to the very same bytes. There, the page saves in under three seconds and a card is read in about seven.

## What changed in 0.7

An optional, paid reader. HoloVault can ask Claude, Anthropic's online model, to read a card from one photo. Nothing changes, and nothing is sent, unless you add your own Anthropic key.

- **Ask Claude.** In Identify card, "Send this photo to Claude" sends that one photo and nothing else about the item. Claude's reading of the name and collector number goes through the same matching as a typed number, so you get the same list of exact printings. On 25 catalogue pictures, clean and then tilted with blur, each of the three models read the name and the number every time, where the on-phone reader managed 23 and 17, then 16 and 7.
- **Wear it can see.** Opus and Sonnet also list wear visible in the photo, which you can add to the item's notes line by line. These are observations from one photo, not a grade and not proof that a card is genuine. Haiku is not used for wear: in testing it reported wear on cards that had none.
- **Your key, kept by Android.** You enter the key in a box that belongs to Android, not to the page. It is encrypted with a key that never leaves the phone's keystore, and it is never in the APK, a backup, the cloud copy or a log. Admin keys are refused. The page that draws the interface never sees the key and cannot reach Anthropic by itself: the app's Android part makes the request, to one fixed address, and accepts only the one kind of request this feature makes (one JPEG and its instructions). The box where you type the key is always hidden from screenshots and screen recording, and it closes if you leave the app.
- **A budget that fails safe.** The app keeps a monthly total. Before each photo it sets aside the most that photo could cost (about 8 US cents with Opus) and replaces that with the real cost only when a full answer arrives, so a request that is lost part-way is still counted and the figure errs on the high side. A request Anthropic refuses outright costs nothing. The budget starts at US$5 a month, and raising it is confirmed in an Android dialog. Set a spend limit on the key's workspace at Anthropic as well: that is the hard stop.
- **Plain reasons when it does not work.** No key, no connection, the budget, a refused key, a reached spend limit or an empty credit balance each get their own sentence, with Anthropic's own words where it gave any.
- **No repeat charges.** An answer is kept on the phone for that photo and model.
- **Models and cost.** Opus 5.6 (about 1 US cent a photo), Sonnet 5.6 (about half a cent) and Haiku 5.5 (about a thirtieth of a cent). Anthropic keeps what is sent to Opus 5.6 for 30 days, as a condition of that model.

## What changed in 0.6

HoloVault can now scan cards with its own camera. This is the first version that asks for the camera permission.

- **Live scan.** Scan → Live scan shows the rear camera inside the app, outlines the card it finds, and photographs it when the card is steady, fills enough of the frame and is sharp and light enough. A manual shutter always works, with or without an outline. Each capture is straightened and cropped to the card; the uncorrected frame is kept beside it in case the outline was wrong.
- **Card after card.** Captures collect in a tray that is saved on the phone as you go, so closing the scanner or the app loses nothing. Any capture can be removed, retaken or turned. Saving creates one draft item per capture, in order, marked "Needs review". The same card is not captured twice unless you tap the shutter for another copy.
- **Camera rules.** The camera runs only while the scanner is open and the app is on screen, unlocked and the one in use. It stops when the scanner closes, when the app locks, when you leave the app and in the Recents view, and comes back by itself when you return. The app does not take the page's word for it: it reads Android's own record of its camera use, and if the camera is still on three seconds after it should have stopped, it ends the page that holds it and opens a fresh one. If even that fails, the app closes itself. Frames are processed on the phone and never stored or sent; only captures are kept.
- **If you refuse the permission.** Live scan explains how to turn it on in Android's settings. Choosing existing photos still works. Taking a photo with Android's own camera app from HoloVault needs the same permission, because Android does not let an app that declares the camera permission open the camera app without it.

## What changed in 0.5

Scanning got more trustworthy. Everything here runs on the phone and needs no new permission.

- **Photo checks.** Each photo is measured for blur, glare, darkness and size. A photo that would make a card hard to judge gets a labelled badge and one line offering to retake or replace just that photo, or to keep it. The limits are deliberately cautious and still provisional: they were set with generated pictures, not yet with a real collection.
- **Binder pages you can come back to.** A page is saved as a draft the moment you choose it. You can close the sheet or the app and resume it from Scan, replace a single pocket with a new photo, and adjust the cut (the margin around each pocket and the position of the whole grid). Saving creates one draft item per selected pocket, in order, and cannot lose or duplicate them if it is interrupted.
- **Identify card.** For a Pokémon card, the app reads the name and collector number from the front, shows what it read with the strips it read from, and proposes the exact printing with its reasons. Nothing is filled in until you tap "Use this printing". The small number is often not read, so the number box is always there to type into: with a read name and a typed number, the right printing came first in 24 or 25 of 25 test pictures. Matching uses an index of about 21,400 English cards bundled with the app, so it works with no connection. A catalogue search happens only from a button that says what it sends (the name and number, never the photo). A printing with several finishes asks which one you have.
- **Backups stay possible.** A saved price guide, watch or alert that can no longer be used (for example one made under an older, looser rule) is left out of a backup or a restore and counted, instead of stopping it.

## What changed in 0.4

Install over 0.2 with the same signing identity. Your collection stays in place. The first start after the update shows "Preparing your collection" while photos move out of item records into their own storage, one item at a time. It happens once, and if you close the app part-way it carries on from where it stopped. On the test emulator a vault of 150 items and 217 photos took about ten seconds.

- **Encrypted backups.** Settings → Backup asks for a passphrase and saves a `.hvault` file through the Android save dialog. The app reads the saved file back and compares checksums before it reports success. It never writes over an existing file. HoloVault cannot recover a forgotten passphrase.
- **Safe restore.** Restore checks the whole file first and replaces the vault only after you confirm. A wrong passphrase, a damaged file, a cancel or running out of space leaves the current vault untouched. Unencrypted JSON backups from 0.1 and 0.2 still restore. Unencrypted export has been removed.
- **App lock.** On a phone with a screen lock, HoloVault asks for your fingerprint or PIN at start. Settings → Security sets how long the app can be away before it asks again: immediately, 1 minute (the default), 5 minutes or only at start. The setting applies to every absence, including time in the camera or a file picker. Version 0.2 closed at start on any phone with a screen lock; that is fixed.
- **Screen privacy.** Screenshots, screen recording and casting are blocked by default. You can allow them in Settings → Security.
- **Editing.** Closing the item editor with unsaved changes asks first. If an item changed or was deleted while you had it open, nothing is overwritten or deleted without showing you, and you can keep your version as a separate copy. A sale you typed but did not add is saved with the item.
- **Large collections.** Screens load small thumbnails instead of every full photo. With 1,000 items and 1,258 photos the app holds about 22 MB of script memory where 0.2 held about 437 MB, and an export grows memory by under 50 MB where 0.2 peaked at 1.7 GB (desktop Chrome measurements, `npm run test:scale`).
- **Staying open.** If Android reclaims the memory of the app's page, HoloVault starts the page again instead of closing.
- **Optional cloud sync.** Off unless you turn it on. See the next section.

## Cloud sync (optional)

Cloud sync keeps an encrypted copy of your items and photos in a private Supabase project that you own, so a second phone can hold the same collection and a lost phone does not lose it. Nothing is sent until you sign in and turn it on in Settings → Cloud sync. The app works fully without it, and without a connection when it is on.

- **What is sent.** Items and their photos, sealed on the phone with a key that only your sync passphrase unlocks. The cloud stores ciphertext. It can see how many items and photos there are, their sizes, when they change and the account email. It cannot see names, values, notes or pictures. Watch rules, alerts, prices and value history are not synced.
- **The sync passphrase.** You choose it when you first turn sync on, and enter it once on each further phone. It is separate from a backup passphrase. If you forget it, delete the cloud copy from a phone that still has the collection and set sync up again.
- **Two phones.** Changes made offline are kept and sent later. If the same item was edited on two phones, both versions are kept: one stays in place and the other is saved as a copy marked "Needs review", which does not count towards totals. An edit always wins over a deletion made elsewhere. Every such event is listed in Settings → Cloud sync.
- **Deleted photos.** A photo you delete is removed from this phone at once and from the cloud copy 30 days later, so that another phone which had not yet received it can still keep it. Deleting the cloud copy removes everything at once.
- **Turning it off.** "Turn off" pauses sync on this phone and keeps its place, so turning it on again sends what changed in between. "Disconnect this phone" signs out and forgets the sync details; joining again later compares the phone with the cloud as a new phone would, and photos deleted shortly before disconnecting stay in the cloud copy until it is deleted. Deleting the cloud copy removes every item and photo from the cloud, turns sync off and leaves the collection on the phone untouched.
- **How long it takes.** On the test emulator the first sync of 150 items and 217 photos (58 MB) took under two minutes, and a second phone received all of it in under three. Sync runs while the app is open.
- **Limits.** The cloud copy holds up to 5,000 items and about 800 MB of photos, and each phone downloads at most 4 GB a month. At a limit, sync pauses with a plain reason and the app carries on. A free Supabase project pauses itself after a week without use; wake it from the Supabase website.

Building with sync needs `.local/cloud.json` holding the project URL and its publishable key. Without that file the app builds and runs with sync shown as not set up. The server side is described in [supabase/README.md](supabase/README.md).

## Run on Android

Install your signed HoloVault.apk on Android 12 or later. Use a current Android System WebView. The primary target is a Pixel 10 Pro XL. No server, cloud account or paid API is required. This is a hybrid Android APK with bundled React screens and Java platform integration.

- Start with **Scan** for photos, manual entry or a grid page. Frame the binder tightly and skip empty pockets. **Read text** runs English OCR locally. Confirm the name and printing yourself.
- In **Collection**, open a copy to record condition, cost and value. Only owner-accepted copies contribute. Three qualifying sold prices override manual value. Unpriced copies do not count as zero.
- **Market** searches English Pokémon printings. Link a card from its guide or use Match printing online. Guide movement compares seven-day and thirty-day averages among loaded cards. It is neither an Australian sales ranking nor investment advice.
- **Watch card** sets an optional AUD target. Enable daily checks in Settings for Android notifications. Background timing depends on Android network, power and force-stop policy. Foreground refresh updates the inbox independently.
- **Settings → Backup** exports and restores encrypted backups. Keep the file and its passphrase somewhere safe and separate. Uninstalling or clearing app storage erases local data. Restore replaces the current inventory after showing you what the backup contains.

## Build

Use Node 22.12+ or 24+, npm, JDK 17+, Android SDK platform 36 and build-tools 36.0.0, bash, zip and openssl. Set JAVA_HOME and ANDROID_HOME if outside the macOS Android Studio defaults.

```sh
npm ci
npm run apk
npm test
```

The first build downloads public starter thumbnails and copies the local OCR worker, WASM and English data from npm. Tests need Google Chrome and use temporary browser profiles. The browser preview is a test harness. Android camera, system prompts, notifications, the app lock and document export require the APK.

`npm test` builds without cloud settings and runs the backup container tests, the sync encryption tests, the Android bridge tests, the photo measurement, card matching and card detection tests, the database-level backup and storage tests, the interface suite and the scanning, card identification, Ask Claude and live scanner suites (Ask Claude runs Anthropic's real SDK against a stand-in for the Android shell: no key is used and nothing is sent; the rules of the server's function are checked there too). `npm run test:scale` measures a 1,000 item vault and takes longer. `npm run test:sync` runs two simulated phones against a local Supabase stack and needs Docker; `npm run test:cloud-claude` tests the server's side of Ask Claude, the Edge Function that holds the key, on the same local stack with a made-up key and a stand-in for Anthropic, and `npm run test:cloud-claude-app` runs the built app in Chrome against that same function; the server's own tests are described in [supabase/README.md](supabase/README.md). `npm run test:shell` tests the Android shell's rules for Ask Claude (what it sends, what that costs, what reaches the page) without a phone, and needs the JDK and the Android SDK from the build with its `sources;android-36` package. `node test/inspect.mjs` decrypts a backup on a computer and prints a content digest, which is how two backups are compared exactly.

`node catalogue.mjs` refreshes `src/catalogue.json`, the bundled index of English cards and sets, from the public TCGdex catalogue in two requests. Run it by hand when new sets come out. It is never run by a build or a test.

Builds create an ignored signing keystore and password under .local on the first run. Preserve both securely, separate from the repository. Use the same signing key for updates and increment versionCode. Every fresh clone produces a different key unless you restore the private files. Never publish those files. The build verifies the APK signature.

## Privacy and data

Inventory and photos use private WebView IndexedDB on the device. Camera scratch space is private and cleared after use. The live scanner's camera frames stay in memory on the phone; captures you have not saved yet are kept in a local store that is left out of backups and of cloud sync. No advertising, analytics or developer keys. Photos are measured and read on the device and are never sent anywhere, with one exception you control: Ask Claude. A photo is sent only on your tap (for one photo, or for a batch whose size and cost are shown first), re-encoded so camera details are dropped, with fixed instructions and nothing else about the item. With the key on this phone it goes straight to Anthropic under your key. With the key on your server it goes to the ask-claude function on your own Supabase project, which forwards it to Anthropic and keeps nothing: that function sees the photo and the answer in readable form, unlike the rest of the cloud copy, which is sealed on the phone. Public lookups disclose search terms, card IDs and IP addresses to their respective services. Only values shaped like a catalogue ID are ever looked up. eBay links open the external browser with the search terms.

Backups are encrypted on the device with AES-256-GCM under a key derived from your passphrase with PBKDF2-HMAC-SHA256 at 600,000 iterations. The file is authenticated in chunks, so a truncated, reordered or altered backup is rejected. The strength of a backup is the strength of its passphrase. There is no recovery path for a forgotten one.

Cloud sync, when on, uses the same primitives: a random vault key is wrapped under a key derived from the sync passphrase, and every item and photo is sealed with AES-256-GCM before it leaves the phone. The APK carries the project's address and its publishable key, which identify the project and grant nothing by themselves. The project accepts one owner account, refuses sign-ups, and stores every row and object behind owner-only rules as a second layer. The project's administrator key never leaves the developer's machine.

Android cloud backup and device-to-device transfer are switched off for this app. The collection moves only through its own encrypted backups and, if you turn it on, its own encrypted sync. There is no separate database encryption key: the local database is protected by Android's app sandbox, the device lock and the app lock, so keep a device lock enabled.

## Known limits

- Ask Claude was measured on catalogue pictures, which are easy. It has not been tried on photos of worn, sleeved or foil cards, or on anything but English Pokémon cards. Anthropic's automatic fallback to another model is left off, because it is a beta and this app is updated rarely: a photo Claude declines is simply reported.
- The app's own budget is an estimate from the token counts in each answer at the prices of 1 January 2027. With the key on this phone it follows the phone's clock: a month that has begun never goes back, but a clock set a month ahead starts a new one. With the key on your server the server keeps it, by its own clock in UTC, and raising it from the app needs no second confirmation. Either way Anthropic's spend limit on the key's workspace is the hard stop.
- With the key on your server, Ask Claude needs you signed in and the project awake: a Free Supabase project pauses after about a week without use and is woken from its dashboard. Answers are deliberately not kept on the server, so if the connection drops at the wrong moment a photo can be charged and its answer lost, and asking again is charged again (about a cent).
- The app cannot check that a photo is sent only on your tap from outside its own interface: the Android part limits where a request can go, what it can contain and how much can be spent, and the interface asks once for each photo.

- Live scan has been exercised on an emulator's virtual camera and on generated frames, not on real cards in a real room. Finding a card is weakest for black-bordered cards (the inner printed frame may be outlined), on tiled or cluttered surfaces, and when the card is small in the frame. A sheet of paper with a card's proportions is outlined too. When the outline is wrong, use the shutter and keep the uncorrected frame.
- A card that runs off the edge of the frame is never captured by itself, but the scanner often says "No card found" there instead of asking you to move the whole card into view.
- If the scanner's page freezes while you are using it, the app steps in only once you leave it: the camera is taken back about three seconds later and a fresh page opens. If the app ever has to close itself, it says why the next time you open it.

- Reading a card's printed text is unreliable for the small collector number: on 25 clean catalogue pictures it was read 17 times, and far less often with tilt, blur or a card that does not fill the frame. Typing the number is the expected path. Full-art cards are the hardest.
- Photo checks have not been tuned on real photos. If good photos get a badge, the limits in `src/quality.js` need loosening.
- The bundled card index is as new as its last refresh. Newer sets are found through the online step until `node catalogue.mjs` is run again.

- Fingerprint unlock, camera capture, long background runs and TalkBack have been exercised on an Android 16 emulator, not on a physical phone. Sync was exercised on the emulator against the hosted project and between two simulated phones, not between two physical phones.
- Passphrases are typed into a web field. While Android's "Show passwords" setting is on (the default), an accessibility service you have enabled can read what you type there, as it can on web pages.
- Restoring the same old unencrypted backup separately on two phones gives each phone its own photo IDs, so sync would treat their items as different. Restore on one phone and join the other from the cloud.
- A cloud document provider that stops responding during an export holds up the next export until Android gives up on it.

Card catalogue and artwork references via [TCGdex](https://tcgdex.dev/faq), guide averages from Cardmarket via TCGdex, indicative FX via [Frankfurter](https://frankfurter.dev/). Pokémon and its artwork belong to their respective owners. This personal project is unaffiliated. Review third-party terms before redistribution. Package versions and licences are in package-lock.json.

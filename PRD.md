# HoloVault · Android product requirements

**Release 0.3 · Implementation handoff**

Build a private, dark Android portfolio for 100+ collectibles. Prioritise Pokémon, support console hardware, games, Beyblades, Bakugan and other items. Target the Pixel 10 Pro XL. AUD is primary and USD is optional. No additional spend, hosted app, paid feed or mandatory account. No automatic purchases.

## What ships today

The Android 0.8 update lets the optional Anthropic key live on the owner's own server instead of on the phone, adds a screen that works through every unidentified card at once, with the phone reading them all first and Claude asked only about the rest after one tap on a stated count and cost, and makes the camera rule hold on Android 17. It builds on 0.7, which added the optional, paid reader: with the owner's own Anthropic key, a photo can be sent to Claude, whose reading of the name and collector number feeds the same exact-printing match; on the phone the key is held by Android and the page never sees it, and a monthly budget fails safe. The Android 0.6 update added live scanning with the app's own camera, which is the first use of the camera permission; the camera runs only while the scanner is open and the app is on screen, unlocked and the one in use, and the app itself makes sure it stops. It builds on 0.5, which made scanning more trustworthy: photos are checked for blur, glare and darkness as they are taken, a binder page in progress is kept until it is saved, and a Pokémon card's exact printing is suggested from its name and number against an index carried on the phone. It builds on 0.4, which protects the collection. Backups are encrypted with a passphrase and checked after saving, restore replaces the vault only after the whole file has been verified, photos are stored apart from item records, the app locks again after time away and screen capture is blocked by default. An optional, end-to-end encrypted cloud copy can keep a second phone in step; it is off until the owner turns it on, and nothing else needs an account or an external service. The one new permission is the one Android requires to show its own fingerprint or PIN prompt.

| Workflow | 0.8 status | Next increment |
|---|---|---|
| Capture | Android camera, multiselect, local English OCR. Photo checks for blur, glare, darkness and size with a retake prompt. Binder pages in 2×2 and 3×3 kept as resumable drafts, with skipped pockets, a pocket replaced on its own, an adjustable cut and one draft item per pocket. Live scan with the app's own camera: the card outlined, straightened and captured when steady and sharp, a manual shutter, and a saved tray of captures turned into draft items in one step | Automatic pocket detection for binder pages, front and back pairing, tuning on real photos |
| Review | Editable identity, reference comparison, condition, notes, owner authenticity, exclusions. Exact printing suggested from the read name and a read or typed collector number against a bundled index of English cards, with the evidence shown and nothing applied without a tap; one question about the finish. Unsaved edits are guarded, a conflicting save offers a separate copy and a delete never removes a version the owner has not seen. Optional and off until the owner adds an Anthropic key: one photo at a time can be sent to Claude on a tap, its reading of the name and number feeds the same match, and wear it points out (Opus and Sonnet only) can be added to notes line by line, never as a grade or a verdict; answers are kept per photo and model. Identify cards: every Pokémon card with a photo and no printing, read on the phone one at a time, each suggestion confirmed with a tap or all the certain ones together with an undo; the rest can go to Claude after one tap on how many photos that is and about what they cost, and a photo that was answered or may have been charged is not sent again | Ask Claude on real phone photos, worn and sleeved cards and other categories. Structured wear observations with the part of the photo shown. Discrepancy checks. No automated authenticity certification |
| Collection | Device-local search, category filters, sold status, paid cost, entered value, dated totals. Photos and thumbnails stored apart from item records. Encrypted streaming backup with read-back verification, staged all-or-nothing restore, import of 0.1 and 0.2 JSON exports | Net profit and like-for-like history |
| Cloud copy | Optional and off by default. Items and photos sealed on the phone before upload to the owner's private Supabase Free project, one owner account, sign-ups refused. Offline changes queue and resend, two differing versions are both kept, an edit wins over a deletion, limits pause sync with a reason. A session that has been signed out is refused at once by every function and by photo storage. The same project can hold the owner's Anthropic key for Ask Claude: one function that accepts only the owner's live session and one fixed request, keeps the monthly budget and stores nothing about the photo or the answer | Watch rules, alerts and history. Background upload. Checks on two physical phones |
| Security | Camera granted only to the app's own pages, for video, while on screen, unlocked and in use; stopped by the app itself on lock, in the Recents view, under the notification shade and on leaving (by the window's focus as well as its position, which is what Android 17 needs), checked against Android's own record of the app's camera use, with the page ended if it does not let go. Device authentication at launch and after a chosen time away, screen capture blocked by default with an owner setting, Android backup and device transfer excluded. The page restarts in place if Android reclaims its memory. The optional Anthropic key is typed into Android's own dialog, which is always hidden from capture, sealed with a keystore key and never given to the page; the shell makes the one kind of request to one address and keeps a monthly budget that counts a request before it is sent. Or the key is kept on the owner's server and never reaches the phone at all | Physical-device biometric and TalkBack checks. The first real answer on a phone, by either route |
| Pricing | Median of three or more manually entered 90-day sales, otherwise personal value for accepted copies. Separate Cardmarket guide for linked cards | Provenance and mismatch rejection, wider categories, approved AU sold feeds if free |
| Market | 18 starter cards plus online English TCGdex search, standard legality filter, 7-day vs 30-day guide averages, eBay AU links | Broader coverage, sales volume, supported deal detection |
| Watch | Buy target in AUD or 10% rise since watching. Foreground refresh and opt-in Android daily network job | Synchronise background events with inbox, configurable thresholds, quiet hours and full device testing |

**The following sections describe the target experience.** Examples are fictional. The status table above and README describe actual behaviour. Free sources may have incomplete data. Never suggest a feature is working by filling a gap with invented listings or price history.

## 01 / What a useful result looks like

Imagine you photograph a Pokémon card. The front identifies the set and number, but the finish is ambiguous. HoloVault asks for a tilted shot. On the back it highlights whitening along the lower edge. You confirm the reverse holo variant and select lightly played. You can save it immediately, even if there are no comparable sales.

> **Illustrative result · Fictional sales**
> Five matching copies sold for A$32, A$36, A$38, A$40 and A$52 delivered in the last 90 days. The median was **A$38**. The middle half sold for **A$36–A$40**. Two graded cards and a bundle were excluded. Tap any sale to inspect it.

Changing the finish clears this estimate and rechecks the evidence. The previous result stays in history with the old identification. You can tell what changed and why.

## 02 / The phone experience

1. **Portfolio.** Open to estimated value, priced versus owned count, last refresh and a prominent Add action. Tap a category to see its items. Separate changes due to buying or selling from changes in market value.
2. **Capture.** Take photos or select several from the library for one item. Choose a category or let the app suggest one. Show a shot checklist, blur and glare warnings, crop, reorder and retake. Offer manual entry throughout. Warn before sending images to Claude and allow saving without AI.
3. **Review.** Show the best candidate beside the photo, alternatives and the distinguishing detail. Ask one specific question when uncertain. Allow edits to every field. Flag likely duplicates with a choice to add a separate copy or update an existing one. Never merge automatically.
4. **Condition.** Link each finding to its source image and location. Separate visible wear, user tests and unknowns. Confirm condition before pricing. Keep the original suggestion alongside corrections.
5. **Market.** Show typical sold price, spread, date range, region, sample size and last sale. Expand to included and excluded sales with reasons. Offer an exact search and Add sale evidence when coverage is weak.
6. **Collection.** Search titles, set numbers and model codes. Filter by category, condition, value, missing photos and unpriced items. Store optional purchase date, total cost, location, tags and notes. Mark sold with date, proceeds and fees. Archive or delete separately.

Use the installed Android app. Respect system bars, the keyboard, text scaling and TalkBack labels. Support camera and file input, an offline inventory and resumable local drafts. Confirm a successful local write before reporting success.

### Dark Android layout

Use five labelled bottom destinations — Home, Collection, Scan, Market and Alerts. Keep Scan centred and reachable with one thumb. Preserve filters and scroll position when returning from an item. Use charcoal surfaces, white text, mint highlights, amber review prompts and signed changes with arrows. Use at least 48 dp touch targets, 4.5:1 text contrast, scalable type and reduced motion. Avoid flashing tickers and decorative panels.

- **Home** leads with a hideable AUD total, market-only movement, priced count and timestamp. Switch the chart between 7 days, 30 days, 1 year and all history. Compare copies priced at both endpoints, disclose coverage and leave gaps where history is missing. Below it, show the review queue and largest movers.
- **Collection** switches between photo grid and compact list. Pin “Needs review” and “Unpriced” filters. Load thumbnails progressively. Remember the last category. Allow multi-select for tags and storage location.
- **Market** opens on Pokémon. Keep three tabs for Trending, Deals and Watching. Each row shows the exact printing, condition, delivered AUD price, sales count and one reason to look. One tap opens history and evidence. A star saves the exact variant without adding it to owned assets.
- **Alerts** holds a dated inbox with read status, saved rules and one-tap mute. Every notification opens the evidence behind it after authentication.

### Binder pages and possible counterfeits

Start with Single item or Binder page. For a page, outline each occupied pocket and show numbered crops in original order. Let the owner adjust boundaries, split, merge or skip. Support a queue of pages with saved progress, per-card retries and a preflight cost check. Pair backs manually when orientation is uncertain. Never assume matching positions on opposite sides of a page.

Save selected cards as drafts in one action. Group uncertain variants, suspected duplicates and authenticity concerns for review. A front-only scan can identify a card while leaving condition unresolved. Require review of high-risk rows individually. Keep separate copies of intentional duplicates.

Use four authenticity states — **Unchecked**, **Needs review**, **Owner accepted** and **Known replica**. Compare visible numbering, typography, artwork layout, texture and foil against reliable references for that exact printing when available. Show specific discrepancies, alternative explanations such as glare, and the next useful shot. Missing references or a poor photo alone cannot justify a counterfeit flag. Request a back, angled foil shot or macro detail as needed. Recommend expert inspection for unresolved valuable cards. Never suggest destructive tests.

Unchecked, flagged and replica cards stay in inventory and outside market totals, gain calculations and owned-item alerts. Allow bulk owner acceptance for clear, unflagged candidates only. Record individual overrides and evidence. Reopen review if new evidence conflicts. Owner acceptance is a personal decision, never a certificate.

## 03 / What to photograph

| Category | Details that change the match | Evidence to request |
|---|---|---|
| Pokémon and other cards | Set, number, language, edition, finish, stamp, raw or grading company and grade | Front, back, corners and angled light for scratches. Check edges, whitening, creases and dents. |
| Consoles | Model code, region, revision, colour, special edition, included accessories | All sides, ports, screen and cropped model label. Ask about boot, controls, battery and output. |
| Games | Platform, region, release, label variant, loose, boxed, complete or sealed | Front, back, media surface, case and contents. Ask whether tested. |
| Beyblades | Generation, maker, release, colour and actual parts combination | Assembled top, underside, separated parts and markings. Look for chipped teeth, tip wear and swaps. |
| Bakugan | Series, character, attribute, power marking and special finish | Closed, open, underside and markings. Ask whether it opens and latches reliably. Record missing parts. |
| Other collectibles | Maker, identifier, variant and included pieces | Overview, markings and damage. Allow a custom description without forcing a match. |

Use near mint, lightly played, moderately played, heavily played and damaged for raw cards. Use a separate cosmetic scale for hardware and toys, plus working, partially working, faulty or untested. Track completeness separately. A clean shell cannot establish function. Missing views remain unknown. Never certify authenticity, predict a professional grade or treat a printed grading label as verified.

## 04 / Market data and trust

A$0 additional monthly spend. Use free sources only. Keep remote AI disabled by default. Keep manual entry available. Test [TCGdex](https://tcgdex.dev/faq) for daily Pokémon guide checks on owned and watched printings. Show European guide prices converted to AUD separately from Australian sold values. Skip missing, stale or ambiguous matches. Where permitted, save dated guide snapshots and enable a separate opt-in guide alert after two fresh observations seven days apart. Calculate changes in source currency to avoid FX-only alerts. Label these “Guide movers” with coverage and dates. Never use them for eBay sales counts or local deal badges. For unsupported categories use owner-confirmed evidence. Automatic local rankings and deals depend on approved free access.

**The main dependency is sold-data access.** [eBay Marketplace Insights](https://developer.ebay.com/api-docs/buy/ref-buy-browse-filters.html) is restricted to existing approved users. [eBay Australia Product Research](https://www.ebay.com.au/sellercentre/product-research) is available through Seller Hub. [The research tool](https://www.ebay.com/help/selling/selling-tools/product-research?id=4853) offers eligible sellers up to three years of research and actual accepted offer prices. Access to that interface does not establish API rights.

- **First usable path.** Generate a copyable search from confirmed fields and link to eBay research. Let the owner enter a sale or upload a cropped screenshot of results they may use. Extract rows with Claude, show them beside the image and require confirmation. Hide seller and buyer details. Label these records owner-supplied. Never ask for eBay passwords or scrape logged-in pages.
- **Automatic path.** Test an approved feed against known examples in every category. Verify territory, final accepted price, shipping, dates, stable IDs, condition, coverage, cost and rights to display, store and derive history before enabling it. Refresh eligible items daily and on demand within quota. If unavailable, preserve the last dated result and offer manual entry.
- **Other signals.** Keep active asking prices and paid guides such as [PriceCharting](https://www.pricecharting.com/api-documentation) in separate panels. Neither contributes to sold-price calculations. Paid feeds are excluded.

### Pricing rules

1. Use the last 90 days on eBay Australia with Australian item location and AUD pricing. Require exact variant, comparable condition, matching contents and functional state. Match graded cards only to the same grader and grade. Exclude bundles, reproductions, mismatched parts, unclear offers and unknown conditions. Explain each exclusion. A generic “used” label alone cannot establish lightly played.
2. Deduplicate by source and transaction ID, flag overlapping screenshots for review. Use single-item final price plus known shipping, excluding separately stated taxes. Free shipping counts as zero. Keep unknown shipping and foreign currencies separate. Store money in integer minor units.
3. With five or more matches, show the median and linearly interpolated 25th–75th percentiles. With three or four, show the median and full range as limited evidence. With fewer, show individual observations only. Allow an explicit wider 365-day view, labelled separately. Never invent a condition discount.
4. Answer “what sold most” with two views. Show the most frequent sold price at whole currency units with ties and no mode if all are unique. Rank variants by distinct sales over the same market and period only with comparable coverage. Label partial samples “among saved sales” and never infer market-wide demand from handpicked examples.
5. Include only confirmed, currently owned copies cleared for valuation with a qualifying 90-day estimate refreshed within 30 days. Expire stale results and recompute when sales age out. Show unpriced and stale counts, never zero-fill. Keep personal valuations separate. Calculate unrealised gain only for copies with both cost and estimate. Show realised proceeds less fees and known cost separately.

### AUD and USD

AUD is the ledger currency. The USD toggle converts the same portfolio and estimates for display. It never switches markets. Show rate, source and date from Frankfurter for personal comparison. Multiply AUD by USD per AUD, round only for display. If the rate is over seven days old, keep AUD and explain why. Save foreign purchases with actual AUD cost and original currency. A separate US market view can follow if Australian sales are sparse.

### Pokémon discovery and buying

Show cards beyond the owner's collection. Default to Australian listings and allow filters for budget including delivery, set, Pokémon, language, finish, condition, graded status and missing cards. Show “Why this card?” with the evidence behind each suggestion. Let the owner hide cards or sets. Keep these views distinct.

| View | Ranking and safeguards |
|---|---|
| Trending | Compare the latest seven complete days with the preceding seven for the same printing and condition. Require at least five distinct sales in each period and continuous feed coverage. Rank by percentage change in median delivered price. Show both counts, both medians and dates. Offer a separate most-sold sort by transaction count. |
| For you | Prioritise starred cards and missing prints from followed sets within budget, then strongest supported savings. Explain the match. Offer a separate playable filter only with current format legality and deck evidence. Never equate rising prices with playability or guaranteed returns. |
| On sale | Show seller-advertised markdowns only when the source supplies both original and current prices. Label them “Seller discount”. Show expiry if known. |
| Below market | Compare an available fixed-price listing including shipping to at least five matching sales in 90 days. Default minimum saving of 10%. Show both AUD and percentage savings. Suppress unclear variants, suspicious listings, unknown postage, auctions and stale offers. |

**Example using fictional data.** A card listed at A$34 plus A$5 shipping costs A$39 delivered. Against an A$45 sold median it is A$6 below market (13.3%). If shipping rises to A$9 the saving drops to 4.4% and the deal badge disappears. A seller markdown alone never triggers a below-market alert.

Open a verified marketplace link for the owner to inspect and buy externally. Recheck stock and price before redirect where supported. Never auto-purchase. Obtain [eBay production approval](https://developer.ebay.com/api-docs/buy/buy-requirements.html) or an authorised listings feed before enabling automatic offers. Without adequate coverage, show saved searches and explicit missing-data states. Never generate trending rankings from a personal sample.

### Automatic updates and Android alerts

Schedule daily Android jobs for unique owned and watched variants. Check live offers hourly where permitted by quota and freshness terms. Display the last successful check per source. Treat daily prices as snapshots. Separate listings, sold evidence and guide prices.

- Let the owner set percentage rises or falls over 7 or 30 days, absolute AUD targets, or a delivered buy price. Proposed default after opt-in is a 10% rise over seven days. A watchlist item can alert even when unowned.
- Compare like-for-like AUD snapshots with at least five qualifying sales each, a positive baseline, fresh data and new sales evidence. Ignore changes caused by edits, purchases, FX, expiry alone or feed changes. Suppress market alerts if daily data is over 36 hours old.
- Notify once on threshold crossing. Rearm after returning below the threshold for a rise, or above for a fall. Apply a 24-hour cooldown per rule and variant. Deduplicate scheduled retries. Group bursts, support local quiet hours and offer a daily digest.
- Request Android notification permission only after the owner enables alerts. Keep the in-app inbox available if permission is denied. Default lock-screen copy to “A saved price alert was triggered”. Reveal names and amounts only by opt-in. Cancel scheduled work on opt-out.
- Example inside the app — “Up 12% this week · A$50 → A$56 · 8 comparable sales · View sales”. Show a data delay notice instead of repeating old alerts during an outage.

## 05 / Security and delivery

Keep a single local owner. Protect activity access with platform device authentication when configured. Treat the public repository as untrusted for secrets. Never commit photos, backups, user names, billing details, credentials or signing material. No inbound links to local items. Keep local HTML bundled, execute no remote scripts and restrict message ports to trusted origins. Use system camera and document grants in place of blanket storage access. Re-encode images to remove metadata.

On-device inference is preferred. No AI provider key in the app. Any future remote analysis requires explicit opt-in, scoped authorisation, minimal image disclosure and an independently enforced zero-overage boundary. Continue allowing manual editing without a connection.

## 06 / Acceptance scenarios for the next release

- Reinstall an update with the same signing identity. Verify the vault remains readable. Test a cancelled biometric prompt, app resume, interrupted capture and reboot scheduling.
- With 150 items, verify responsive scrolling and memory use. Export, clean-install in a disposable emulator and restore. Validate corrupt input before replacing data.
- Save a 3×3 page containing seven cards including two copies. Skip two blanks. Survive rotation and retries without losing or duplicating drafts. Keep replicas and unchecked copies outside totals.
- Three matching sales trigger a median. Removing one returns to manual or unpriced. A mismatched printing must invalidate the previous comparison.
- Simulate a stale feed, denied notification permission, expired offer, no FX and duplicate jobs. The inventory remains usable. One genuine threshold crossing should generate one alert.
- Review the interface at 360 and 448 logical pixels with large text, gesture navigation, TalkBack and a keyboard open. Never hide important content under the navigation bar.

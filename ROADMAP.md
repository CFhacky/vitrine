# Vitrine development through 1.0

Development branch **codex/vitrine-collector-preview**, PR #1. Preserve main and all live cabinets. Each implementation pass should start from the current remote head, identify overlapping work, make isolated changes, test them, and update this record with the evidence. Use npm run verify (Node 22.16 and Chrome). Never commit generated outputs, installed packages, test profiles or collection data. Keep failures actionable and distinguish an untested feature from a working one.

## Release readiness on 2026-12-30

**Development preview. No 1.0 candidate yet.** Keep every test on disposable profiles. Keep WebKit experimental until repeated PDF survival and metadata edit tests pass. Recheck the GitHub branch head, any running job and local edits first.

| Area | Demonstrated in isolation | Still required |
| --- | --- | --- |
| 0.2 | Partial chapter recovery, drift rejection, journal and process-crash tests | Authorized multi-host source validation, physical disk loss and power failure |
| 0.3–0.4 | Edition links, smart collections, responsive reader, keyboard controls | Physical touch devices, screen readers and wider migration samples |
| 0.5 | Reversible layouts, original-preserving publishing, ZIP64 and delta backups | Large illustrated workloads, removable media and independent reader compatibility |
| 0.6 | Native catalog, watched-folder and browser transfer prototypes | Same-machine shell comparison, full native integration, drives, durable background work, notifications, installer, upgrades and rollback on Windows |
| 0.7 | English page OCR, PDF text, tag navigation, suggested visual matches | Licensed multilingual material, automatic region accuracy and sustained indexing |
| 1.0 | Automated accessibility and privacy checks, synthetic restart and migration fixtures | WebKit failures, manual accessibility, real-device performance, clean installation and rollback, independent release review |

## Working preview

- Collection recovery records source inventories, retries specific gaps after restart and retains suspected credits for review. Original files are kept. Transactional stitches can be reversed. Backups include hashes, notes, volumes, settings, held pages and reading state.
- Three themes, cover gallery and list, personal cover selection, reading spotlight, search, single pages, spreads, continuous reading and per-series preferences.
- Local CBZ/ZIP including ComicInfo and natural ordering. Volume Studio saves chapter assemblies, custom order, PDF chapter outlines, folder and CBZ output. Page notes and bookmarks support tags, search, cross-chapter navigation and Markdown export.

- Folder preview, natural order and selective local imports. Remote release preview supports decimal, lettered and named releases. Interrupted discovery and offline failures keep the selected requests in the queue.
- Editable series details, searchable authors and story arcs. Cabinet verification reads raw records. Repaired pages retain prior bytes and IDs. Concurrent title, tag and move edits use the latest stored image.

## Next independent tasks

Start with the following reproducible cases. Double-check the latest branch before changing files.

- Test retry timing on an authorized multi-host network fixture, long outages and abrupt machine shutdown during a partial chapter.
- Evaluate index maintenance, validation, migration and rollback on diverse licensed scans. Measure writes as well as startup. Keep originals available for offline reading, stitching, exports, verification and recovery.
- Test interrupted restore under real disk pressure and unexpected termination. Validate additional archive versions.

1. **Integrity and acquisition.** Extend recovery tests to abrupt process loss and disk exhaustion. Retain recoverable originals. Add source diagnostics and measure server pacing under sustained transfers. Exercise authorized live sources separately from synthetic fixtures.
2. **Library and reading.** Check alternate editions across profile transfers. Finish responsive navigation, accessibility and physical device tests. Verify stitched references across upgrades and transfers. Test additional legacy chapter migrations and ambiguous matches across backups. Preserve intentional spread and vertical reading order.
3. **Studio and archives.** Improve seam analysis, quality reports and page classification with a labelled corpus. Check PDF attachment transfers across nested stitches and the hold queue. Add further export presets. Measure end-to-end large archive memory in the browser and test ZIP64 reader compatibility and incremental backups with removable media.
4. **Desktop.** Compare Tauri and Electron on the actual importer, reader and background job under the same hardware conditions. Produce a local Windows test build with direct-to-disk originals, selectable drives, in-place indexing, watched folders, background transfers, notifications, installer and recovery. Keep browser compatibility. Evaluate optional personal server sync separately.
5. **Intelligence.** Evaluate established local OCR and visual retrieval on licensed multilingual illustrated fixtures. Extend PDF and English page search to other languages and test visual matching, edition comparison, spoiler-safe subject indexes and notebook references. Benchmark quality before any model integration. Preserve all original artwork and disclose generated derivatives.
6. **1.0 candidate.** Verify large-library startup, latency and memory, accessibility, privacy and local-only defaults, clean installs, backup recovery, upgrade/rollback, compatibility and documentation. Recheck boundaries with independent review. No live migration, merge, deployment or public release without separate authorization.

## Evidence ledger

- Initial preview 88e9b3d. Typecheck, 61 tests, production build and two offline Chrome suites. Seven widths, interrupted jobs and fresh-profile restore of 144 image hashes.
- Collector tools pass 649bcef, 2026-12-30. npm run verify passed with 71 tests, production build and four Chrome suites covering import recovery, gallery, Studio, archive readback and notebook. Verified a reversed two-chapter CBZ in a separate cabinet with all 12 SHA-256 digests unchanged, and restored saved assemblies and notes in the 144-page backup test. PDF test resolves bookmarks to physical pages. Browser fixtures use generated pages and mocked remote acquisition. Build warnings include chunk size and library directives. No claim of live-source coverage, large-library acceptance, native installer readiness or final release.

- Integrity pass. Added baseline SHA-256 for new imports and stitched derivatives. Cabinet verification checks readability, checksum mismatches, retained images, orphan shelves, stale bookmarks and recorded inventories. The audit browser fixture injects one wrong digest and compares the stored records before and after verification. Legacy images without digests remain explicitly unverified. The next repair pass should preserve good pages and original identifiers, rerun only damaged items, and check interrupted writes.
- Full verification passed on 2026-12-30 for the integrity pass. TypeScript, 76 automated tests, production build and five Chrome suites passed, including the read-only mismatch check.

- Recovery and reading pass, 2026-12-30. npm run verify passed with 80 tests, typecheck, production build and five browser suites. Repair detected a missing page after a previously complete import, fetched one item and preserved five existing IDs and six hashes for both error and truncation fixtures. Waiting URLs keep their chapter ranges and support reordering, removal and restart after reload. The reader supports 100-400% zoom and keyboard panning, tested at mobile and desktop widths. Active requests can still be lost before initial discovery creates the import record. Test real source changes separately.

- Collection and repair pass, 2026-12-30. npm run verify passed with 90 tests, typecheck, production build and six Chrome suites. Verified selective 12.10 import recovery, offline queue retention, folder selection, metadata and arc backup restoration, rollback of repaired images after fresh-profile restore, three stale editing tabs, malformed records at boot, injected quota exception and transaction abort. Two-tab journal checks verified selective rollback. Disk exhaustion and crashes between separate database commits remain unverified.

- Startup measurement, 2026-12-30. Run node scripts/startup-browser.mjs for the isolated 1,000-JPEG fixture. Three Chrome restarts produced 383/679/358 ms from navigation to library DOM and median 92 ms for reading the page store. In a separate warm-process 5,000-PNG experiment, median gallery DOM took 532 ms and reading all page records took 291 ms. The datasets and startup conditions differ. Test realistic large scans separately.

- Backup validation pass, 2026-12-30. npm run verify passed with 95 tests, TypeScript, production build and seven Chrome suites. Backup import rejects invalid preferences before writing. A partial metadata test record failed validation and was corrected to match the series editor format. Two-tab journal tests now run in the regular suite and exercise concurrent restores, stale preflight, selective rollback and duplicate-key abort.

- Joined-page annotations and library loading, 2026-12-30. npm run verify passed with 97 tests, TypeScript, production build and seven Chrome suites. Verified both original notes after join, undo, reload and split, draft protection, jumps and export. New joined notes target original pages. Old join-only notes may need manual relinking. Scoped ESLint showed zero errors and two React Refresh warnings. Five fresh Chrome processes per version with 5,000 generated JPEGs showed median processing after IndexedDB read of 87 ms before and 59 ms after caching shelf IDs and URL parsing. The optional VITRINE_PAGES=5000 benchmark passed with 100 covers rendered on each restart. Median navigation to library DOM was 819 ms when run concurrently with the full suite. Storage format unchanged.

### Stitch and restore recovery, 2026-12-30

Started at a1a03eb56f716b0850ffeb749e6362de5eda0b22. Integrated the concurrent startup fixture correction at 5cca87b and the original-part controls and library optimizations at 1a0c20ef9595fca2b81f895476bb9ad3e7853fd0. On Linux with Node 22.16.0 and headless Chromium 158, npm run verify passed TypeScript, 99 tests, the production build and nine Playwright suites. Scoped ESLint passed for all changed JS, TS and TSX files. Existing bundle size, dynamic import and library directive warnings remain. Removed unused external font connections from the root route. No live cabinets or live sources used.

- Reproduced the wrong cover after stitching. Stable page references now resolve to the visible image. The notebook edits a join and each original separately. Undo carries the join ID on the top original. Both immediate undo and reopening before splitting passed. An aborted write preserved four original IDs and SHA-256 digests. Original notes, a new joined note, bookmarks, a top-page cover with bottom-page resume, jumps and cabinet audit passed. Unit tests include nested joins and conflicting references.
- Recovery uses a persisted rollback plan, Web Locks and a receipt in the cabinet transaction. Closing the restoring tab after journal commit or preference changes rolled back its work. Closing after cabinet commit preserved it. Tests retained second-tab edits and retried a rollback after simulated quota failure. The first integration run exposed a leftover shelf receipt. Retiring it after durable checkpoint deletion restored exact equality in the existing 144-image test. Equal-value preference writes cannot identify which tab wrote them. Keep other tabs closed for normal restores.

### Startup baseline, 2026-12-30

Run `node scripts/startup-browser.mjs 5000 scan` or substitute any row below. Each cell is the median over three browser restarts at 50 and 1000 pages or five at 5000 pages. Some samples ran alongside verification, so compare under controlled load before drawing performance conclusions. Times in milliseconds from navigation except the pieces store read duration and longest task. Gallery includes first cover decode, then an automatic reader open. Both rendering checks allow two frames. Zero means no long task observed. Heap is used JS heap after reading, excluding native image and browser memory.

| Fixture | Pages | Store read | Gallery | First readable | Longest task | Heap MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| compact | 50 | 11 | 203 | 253 | 0 | 6 |
| compact | 1000 | 111 | 356 | 407 | 0 | 6 |
| compact | 5000 | 311 | 614 | 664 | 60 | 10 |
| scan | 50 | 11 | 240 | 290 | 0 | 5 |
| scan | 1000 | 83 | 386 | 436 | 0 | 6 |
| scan | 5000 | 528 | 1243 | 1306 | 107 | 10 |

The 5000-scan fixture stored 2,645,077,200 logical bytes using repeated synthetic 1600×2400 JPEG samples. Compact pages are 240×360. OS caches can remain warm. This establishes a baseline for metadata loading experiments. Windows, diverse real scans, total memory and release thresholds remain unverified.

### Windows browser verification, 2026-12-30

Reopened scheduled revision c4ac946 in the isolated Windows build. The restore suite could not resolve the virtual entry for scripts/restore-fixture.ts. Replacing the matching plugin with a real fixture module fixed it. The complete npm run verify then passed TypeScript, 99 tests, production build and nine installed Chrome suites on Windows, including interrupted restore and stitch abort. Scoped ESLint across src, scripts and vite.config.ts returned zero errors and two React Refresh warnings in series-details.tsx. Native desktop packaging and the six-fixture Windows performance matrix remain outstanding.

### Cross-tab imports, notebook recovery and Studio, 2026-12-30

Started from c4ac94617e667929e8134b0ad299871afcfb41b9. Verified the isolated replica against GitHub and incorporated the Windows restore entry from 8b0e15f1e282789ed46eddbe56bf51a89f64bc8d. On Linux, Node 22.16.0 and Chromium 158, npm run verify passed typecheck, 109 tests, production build and ten browser suites. Scoped ESLint passed. Synthetic data only.

- Reproduced a stale tab overwriting the active range. Web Locks serialize queue edits and importer ownership. Each edit rereads the v1 queue and identifies the exact range or selection. The owner refreshes committed placement data. Stop interrupts stalled discovery. Restore rejects active imports and waiting-only cabinets. The three-tab test closes the owner, races two resumes and adds work during streaming. Six releases produced six downloads, six completed journal rows and six stored images. Closing before a queue change is acknowledged can still lose that change.
- Notebook manually links missing notes and bookmarks with confirmation and reversible aliases. Checked an ownership conflict across 144 pages, clean-profile stitched transfer, split, audit and removal. Chromium touch emulation exercised both reading directions, spreads, continuous scrolling, keyboard focus, and the reproduced unwanted page turn while panning. Physical handsets remain untested.
- Studio contact sheets store page placements separately from originals. Inventory drift blocks export. Tested undo, cancel, 320 px controls, CBZ order by SHA-256, and PDF order after restoring the volume. The existing pdf-lib now fits art to A4 or Letter with selectable margins. Tested a 12-page 792 × 612 pt export, margin transforms and original sizing.
- Closed tabs and restarted Chromium with disposable persistent profiles at the journal, preference and cabinet boundaries. Recovered through actual localStorage quota exhaustion. A fixed synthetic archive from 88e9b3d retained original bytes, decimal resume, bookmarks, covers and settings. A controlled browser close does not establish power-loss safety or physical disk exhaustion.

### Reading, editing and archives, 2026-12-30

Continued from 1e9af082e62e51d715239ba4224c93cbf29d47fd.

- Gallery smart collections and the 60 most recent distinct reading locations support direct jumps. Read later orders saved chapters across series using page anchors. Chromium checked narrow screens, cross-series turns, reload and stitched references. Display trim leaves files unchanged and falls back to full margins if unsupported.
- Studio supports pixel crops before quarter turns. Checked edited corners and SHA-256 values, unmodified originals, stale dimensions, physical PDF layout, and a page review report with checksum status, resolution warnings, duplicates and decode errors. Edited outputs flatten animations to a still.
- Incremental backups use the existing checksummed manifest structure. Each update depends on one matching full file. A regression reproduced unreadable restored pages when the backing file changed after verification. Verification now retains independent bytes. Tested deletion, addition, history, resume, replacement undo, mismatched base and corruption. Both files were overwritten after successful verification and restored data remained intact. The two-page fixture used 3,745 bytes for the update vs 12,480 bytes for a new full copy. No chaining or encryption.
- Kept classic ZIP and CBZ for compatibility. JSZip uses 32-bit output offsets. Adopted BSD-3-Clause zip.js 2.31.1 core for sequential uncompressed ZIP64 streaming, workers disabled and no remote codecs. See [JSZip limits](https://stuk.github.io/jszip/documentation/limitations.html) and [zip.js](https://github.com/gildas-lormeau/zip.js). Run node --experimental-strip-types scripts/zip64-check.mjs --large with Python 3 and 6 GiB free in temporary storage. On Linux a 4,299,350,136-byte archive of 1,025 repeated synthetic 4 MiB payloads took 18,010 ms to write, with sampled Node RSS peaking at 204 MiB. Python zipfile read back all entries, CRCs, names, lengths and SHA-256 digests and checked the final offset beyond 4 GiB. This measures the writer only. Studio still prepares its file list first. Native picker behavior, real collections and reader compatibility require separate tests.
- Ran node scripts/startup-browser.mjs 1000 mixed compare on integrated code. Three alternating Chromium restarts per variant, 375,987,040 logical bytes of synthetic images. Median full / metadata in ms for store 99 / 10, gallery 396 / 367, first readable 446 / 417, next page 50 / 50. After the turn, summed process RSS 533 / 515 MiB, PSS 227 / 212 MiB and JS heap 6 / 8 MiB. The prototype fetched 22 full records. This read-only index excludes construction, updates, validation and migration. The production store remains unchanged.
- After a clean npm ci, npm run verify passed on Node 22.16.0 and Chromium 158 on Linux. TypeScript, 128 tests, production build and ten browser suites. Scoped ESLint passed. Browser tests covered a simulated picker backed by a real origin-private file, picker cancellation, mid-write cancellation, a disk-full exception, ZIP64 directory readback and twelve ordered image hashes. Public archive metadata now defaults to withholding addresses and raw page titles. Checked opt-in reset and credential, query and fragment removal. User-chosen names and embedded metadata may still identify a source.

### Editions, publishing and local PDF import, 2026-12-30

From 1b52432, npm run verify passed TypeScript, 142 tests, production build and all ten offline Chromium suites on Node 22.16.0. Scoped ESLint and git diff --check passed.

- Linked alternate editions retain independent reading progress. Story arcs and saved Studio chapters use versioned references. Ambiguous references stay visible for manual relinking. Migration tests cover page placement and edits.
- Front and back text sheets are generated locally. Tested archive order and PDF outlines on physical pages 2 and 8 with a front sheet. Bounded export history distinguishes file writes from requested downloads.
- PDF.js renders local PDFs with a bundled worker. Verified two rendered page colors, duplicate handling, a malformed file, rejection of 301 pages, cancellation at 300 and byte-exact recovery of the original after reload. The first page carries the original. Removing it can lose the attachment. Complex fonts, forms, annotations and external codecs need separate coverage.
- Local Tesseract evaluation with five installed language/direction packs on ten generated illustrated pages (English, French, Spanish, horizontal and vertical Japanese). Run `node scripts/ocr-benchmark.mjs --require-all`. Automatic layout gave 59.3% character error, 38/84 words and 2/16 Japanese phrases located at 240.5 ms median. Language-specific layout improved to 39.7%, 63/84 and 2/16 at 258 ms. Supplying the true dialogue rectangles and order gave 0%, 84/84 and 16/16 at 439.5 ms. This last measurement is an upper bound on these fixtures, not automatic detection. Test unseen layouts and licensed material separately.

### Searchable pages and reversible spreads, 2026-12-30

From 07dcd3d, a clean offline npm ci and npm run verify passed with 151 tests, TypeScript, production build and twelve Chromium suites. Changed-file ESLint and whitespace checks passed.

- Reader search indexes saved text on demand. New PDF renders carry text and approximate line rectangles when available. Verified a known line and its normalized coordinates on a two-page PDF alongside an image-only page. Search tests check stale digest exclusion, mixed-source phrases, responsive highlights, paging, keyboard focus and cross-series navigation at 320 and 1280 pixels. PDF text can include hidden content. Vertical, rotated and complex font layout need broader testing.
- English OCR is explicit per page. The model, core and worker use bundled same-origin assets. An offline Chromium fixture refused a mismatched checksum and protected existing PDF text. Cancelling real recognition wrote nothing. A clean retry downsampled a 3000×4500 image, recognized 4/4 words with minimum box intersection-over-union 0.9837 in 1593 ms, and preserved both indexed text and original SHA-256 across reload. This simple sample does not establish accuracy on illustrated pages.
- The development-only pixel detector in `scripts/ocr-benchmark.mjs --holdout --require-all` located 30/30 regions among 64 proposals on ten unseen synthetic scenes. It found 50/50 words and 11/12 Japanese phrases with 20% character error, 799 ms median total and 140.5 ms mean detection on the repeat run. False positives include windows. Do not enable unattended indexing based on this result.
- Studio horizontal pairs support both reading directions. Tested a 483-pixel RTL seam, exported composite and source hashes, 13-page PDF, undo, reload and separation back to 14 original pages.

### Interrupted chapters, source pacing and comparison, 2026-12-30

From 8f1cd95, npm run verify passed TypeScript, 163 tests, production build and twelve Chromium suites. Scoped ESLint and whitespace checks passed.

- Crashed the owner renderer midway through a frame after ten noncontiguous page commits. Restarted Chromium in the disposable profile and raced two Resume actions. Downloaded just four gaps and two queued pages with all 16 hashes and positions verified. A truncated rediscovery originally erased the inventory. Both truncation and reversal now preserve the original manifest and four gaps, continue the next request and permit a successful journal Retry when the source returns. This tests renderer loss and controlled browser restart, not power loss.
- Per-host server scheduling spans discovery, image fallback, stream and redirects in one process. Starts at three, grows to five on success, halves on HTTP 429 or 5xx and handles Retry-After up to 24 hours. Longer than ten seconds defers new work to recovery. Tests use synthetic responses for cancellation, warm-up, throttling, host independence and interleaved frame indices. No live traffic.
- Compared linked editions at 320, 768 and 1280 pixels with independent offsets, overlays and unchanged progress. Tested read-through notebook tags and optional text scope excluding later, skipped and unrelated pages. Reader UI now exercises actual local OCR with cancellation, Escape, retry, reload and two highlighted words.
- Same-series Studio inserts and replacements were verified by seven CBZ page hashes after reload and restoration. Seam review tests cover 48 synthetic samples, a 320-pixel viewport, full-resolution preview, mismatch warning, cancellation, selective join and undo. The pixel difference is advisory.

### Selective ZIP64 import and PDF retention, 2026-12-30

From dab23a6, npm run verify passed TypeScript, 166 tests, production build and twelve Chromium suites. Changed-file ESLint and whitespace checks passed. No live material used.

- **Large ZIP** uses the existing folder preview with lazy zip.js entry reads. Tested CRC failure on a selected entry, skipping that entry, natural order, chapter positions, deflate, malformed directory and duplicate or unsafe paths. Selected images get the same decode, dimension and SHA-256 checks as folders. Unselected payloads are not verified.
- Ran `VITRINE_BROWSER=chromium node scripts/book-browser.mjs --large` with over 6 GiB free. A 4,295,156,158-byte ZIP64 contained two PNGs separated by 1,024 stored 4 MiB padding files. Selecting the last chapter, opening its preview, saving and reloading took 603 ms from file selection. Only its PNG arrived in the cabinet and the exact bytes and SHA-256 matched. This tests a real offset beyond 4 GiB, not multi-gigabyte image throughput or memory. Further tests need real large illustrated chapters and other readers.
- PDF attachments now transfer within the page deletion transaction. An injected transfer abort retained both pages. Tested deletion, Undo without duplicate attachment, another deletion, byte-exact download after reload and final removal. Recheck nested joined originals and holds.

### Backup preflight, print quality, accessibility and desktop storage, 2026-12-30

From 31765b7, npm run verify passed 180 tests, TypeScript, production build and thirteen Chromium suites. Scoped ESLint and whitespace checks passed.

- Full and incremental backup preflight now checks journal structure, held records, nested originals, text layers and PDF attachments. A valid file checksum with a malformed job label previously enabled Restore. The regression now rejects this record and revokes the previous action. Restored a PDF into a fresh profile with matching original bytes, pixels and text coordinates.
- Studio review classified 48 labelled synthetic PNG/JPEG samples for colour, transparency, contrast and near-blank content without discarding pages. Added A5, A6 and ISO B5 with alternating inner gutters. Checked a 14-sheet output with 15 mm extra binding space. PDF embedding now requests each image on demand. The document still resides in memory.
- Twenty axe-core scans across themes, mobile and desktop found zero reported violations and no horizontal overflow. Incomplete checks include colour contrast and hidden focus targets. Manual keyboard and assistive technology verification remain required.
- Isolated desktop prototype under `src/desktop` exercises direct-to-disk deduplicated objects, a SQLite revision catalog and reference-only indexing. Verified changed, missing and corrupted sources, cancellation and a child process exiting after publishing one file but before catalog commit. A retry reused the object without a partial batch. Tests run on disposable Linux directories with Node 22.16 [experimental SQLite](https://nodejs.org/download/release/v22.16.0/docs/api/sqlite.html). No native APIs are wired to the browser.
- [Electron utility processes](https://www.electronjs.org/docs/latest/tutorial/process-model) could run the Node storage code separately from the renderer. [Tauri sidecars](https://v2.tauri.app/develop/sidecar/) would require per-target binaries or a native rewrite. Keep both candidates open. Windows hosts were offline and this Linux runner lacks Rust and WebKitGTK. Compare identical cabinet fixtures, renderer latency, background transfer recovery, memory, installer size and updates on one Windows machine. Neither desktop shell has passed acceptance. The prototype uses hard links, checks headers rather than a complete decode, and can leave unreferenced files on interruption. Keep it isolated from real data.

### Crash recovery, visual comparison and PDF cancellation, 2026-12-30

From ccd9778, npm run verify passed TypeScript, 180 tests, production build and fourteen Chromium suites. Scoped ESLint and whitespace checks passed.

- An abrupt browser crash after IndexedDB commit reproduced old covers and theme after restore. With the checkpoint still present, recovery reapplies only preferences still at their before values and preserves divergent edits. Ran `node scripts/restore-browser.mjs --crash` in disposable profiles. Crashes after journal and preferences rolled back, and the cabinet checkpoint recovered committed data. This does not cover power failure or a crash after retiring the checkpoint.
- Compared the existing 64-bit difference hash with normalized grayscale correlation for layout matching. On 32 generated three-panel scenes with new lettering, grayscale, half-size JPEG compression and 0%, 5% or 12% edge crops, top-one matches were 32/28/3 versus 32/32/30. The correct page appeared among the five suggestions in all 96 cases. A 32-page query with two unusable candidates took 47 ms. Verify real licensed editions and absent matches separately. The reader never adopts a match automatically.
- Modal tests now cover focus containment and return, shortcut isolation, keyboard help, Save, PDF and Inspect. All 22 axe states passed with incomplete contrast and hidden-focus checks still open.
- PDF progress supports cancellation before download without changing history or saved hashes. Run `node scripts/pdf-publish-browser.mjs 48 lazy` and repeat with `array`. Three alternating Linux Chromium trials per mode on 48 generated 768×1024 PNGs gave median sampled peak process PSS of 409 MiB for arrays and 275 MiB on demand. Median encoding took 6377 and 6420 ms respectively. All six PDF downloads reopened with outlines. This is encoder-only synthetic evidence.

### Desktop folder and browser transfer prototype, 2026-12-30

From a5f8247, npm run verify passed 189 tests, TypeScript, production build and fourteen Chromium suites. Changed-file ESLint and whitespace checks passed.

- The isolated desktop prototype reconciles one nonrecursive input folder on startup and after file events. Tested an actual rename, concurrent rescan requests and changes while stopped. A bad image is reported separately. A missing source never deletes a managed copy. Reopening without the source permits offline reads of copied objects. Invalid catalogs and stale concurrent revisions are refused.
- `node --experimental-strip-types scripts/book-browser.mjs --native` staged three synthetic source files on disk, removed the disposable input, reopened the catalog and transferred the latest pages through a verified Vitrine backup into a clean Chromium profile. Verified natural order, all three byte sequences and SHA-256 digests and first-page reader decode. Transfers are bounded to one series and 256 MiB. They assign new identifiers and exclude desktop version history. No desktop user interface, installer, notification service or physical drive testing yet.

### Cross-browser checks, native binding and publishing, 2026-12-30

From c2be466. Isolated fixtures only. No installer, release or deployment.

- Run the book, metadata, ocr, text-search and visual scripts under scripts/ with the -browser.mjs suffix and VITRINE_BROWSER set to firefox or webkit. Firefox 157 passed all five. Firefox refuses intercepted navigation in offline mode, so the fixtures reject nonlocal requests at the route instead. Chromium-only touch and crash cases remain separate.
- WebKit 27.2 passed visual ranking. Disposable persistent profiles enabled initial Blob writes that failed in ephemeral contexts. Reproduce OCR image readback failure after recognition and reload (NotFoundError), failed image decoding in search and linked edition comparison (EncodingError), and original PDF download timeout after deletion and Undo. Initial PDF rendering and a fresh backup transfer passed first. Investigate stored Blob lifetime. A simple standalone rewrite and reload succeeded, so the cause remains open.
- Desktop catalog v2 binds the source tree and verifies current hashes before upgrading v1. Tested 500 files and 1,000 revisions. Missing legacy sources block migration. A changed drive identity needs explicit relinking. A waiting SQLite writer could publish stale files after source loss. Post-lock checks now reject changes. Seven forced-loss copy/reference scenarios committed no unintended rows. Complete unused objects can remain after interruption.
- ZIP64 and folders prepare Studio pages on demand. Tested cancellation during rendering, preserving a prior ZIP64, partial folder warning after 13 files, CBZ cancellation and a fresh 17-file retry. In one 96-rotated-PNG Chromium comparison, the save dialog appeared in 56 ms versus 4919 ms before. Sampled peak process PSS fell from 634 to 526 MiB while total time increased from 6285 to 6976 ms. Both archives measured 80,888,421 bytes with CRCs and image hashes checked. Repeat with VITRINE_STUDIO_BENCH=96 and the library browser suite.
- npm run verify passed 196 tests, TypeScript, production build and fourteen Chromium suites before the final native lock and reduced-motion changes. Rechecked TypeScript and 198 tests with the lock correction, plus the native transfer browser suite. One repeat timed out waiting for PDF cancellation, then passed on retry. Monitor that timing. Scoped ESLint and whitespace passed. The new accessibility fixture passed 23 states each on Chromium, Firefox and WebKit. Incomplete checks remain behind overlays. Manual screen-reader and physical-device coverage is outstanding. Repeat full verification at the next head.

### Restore pressure, reader focus and WebKit readback, 2026-12-30

Run 560eb813-790c-8330-bace-bdf8161371bf, isolated integration 39ba, source [4cb5be1](https://github.com/CFhacky/vitrine/commit/4cb5be1485e040f1d91131eac73caf3dff7d58ba). UTC observations bound work, not CPU or uninterrupted active time. A concurrent retry used a separate checkout. The Windows connector reported a monthly limit.

- **39ba/root**, 16:07:41–16:13:31 observed. Reproduced WebKit OCR NotFoundError after reload. [Chromium quota fixture](scripts/restore-quota.mjs) ran under a 2 MiB origin allowance with an 8 MiB payload. Restore rolled back preferences, held pages and jobs. After lifting the limit the same payload matched SHA-256 from another tab. Run VITRINE_BROWSER=chromium node scripts/restore-browser.mjs --crash. Tab, process and forced crash at three boundaries and legacy recovery passed. Physical disk exhaustion remains open.
- **39ba/storage**, 16:09:03–16:12:36 checkpoint. [OCR](scripts/ocr-browser.mjs) failed after metadata rewrite even with narrower routing. A [verified independent copy](src/lib/page-digest.ts) before saving OCR passed two WebKit runs, four words, minimum IoU 0.9497, original digest retained. Two [copy tests](src/lib/page-digest.test.ts) passed. Costs another read and hash on successful recognition.
- **39ba/ux**, 16:09:08–16:11:23 checkpoint. Reproduced Tab escaping settings and B changing the bookmark behind it. [Reader](src/components/cabinet/reader.tsx) now uses the existing dialog primitive. [Accessibility](scripts/accessibility-browser.mjs) passed 28 states per engine on Chromium, Firefox and WebKit including five nested Studio dialogs. Incomplete axe contrast and hidden-focus checks still need review.
- **39ba/qa**, 16:09:15–16:12:36 observed. Excluding local Blob URLs from network interception restored [text highlights](scripts/text-search-browser.mjs) and [comparison](scripts/metadata-browser.mjs) in WebKit, with a metadata timeout before a passing retry. [PDF fixture](scripts/book-browser.mjs) separately checks rendered and attached bytes. Transfer and Undo passed once, then repeat reads failed on a rewritten PNG. Keep WebKit collection work blocked. Next repeat survivor readback and cancellation, and run full verification on the integrated head.

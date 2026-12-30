# Vitrine development through 1.0

Development branch **codex/vitrine-collector-preview**, PR #1. Preserve main and all live cabinets. Each implementation pass should start from the current remote head, identify overlapping work, make isolated changes, test them, and update this record with the evidence. Use npm run verify (Node 22.16 and Chrome). Never commit generated outputs, installed packages, test profiles or collection data. Keep failures actionable and distinguish an untested feature from a working one.

## Working preview

- Collection recovery records source inventories, retries specific gaps after restart and retains suspected credits for review. Original files are kept. Transactional stitches can be reversed. Backups include hashes, notes, volumes, settings, held pages and reading state.
- Three themes, cover gallery and list, personal cover selection, reading spotlight, search, single pages, spreads, continuous reading and per-series preferences.
- Local CBZ/ZIP including ComicInfo and natural ordering. Volume Studio saves chapter assemblies, custom order, PDF chapter outlines, folder and CBZ output. Page notes and bookmarks support tags, search, cross-chapter navigation and Markdown export.

- Folder preview, natural order and selective local imports. Remote release preview supports decimal, lettered and named releases. Interrupted discovery and offline failures keep the selected requests in the queue.
- Editable series details, searchable authors and story arcs. Cabinet verification reads raw records. Repaired pages retain prior bytes and IDs. Concurrent title, tag and move edits use the latest stored image.

## Next independent tasks

Start with the following reproducible cases. Double-check the latest branch before changing files.

- Save two distinct notes, a cover, a bookmark and a resume point across two pages. Stitch, reload, navigate to each note and undo. Preserve both original identities and avoid duplicate annotations. Test new notes on joined pages as well.
- Interrupt a restore after the import journal commits and before the cabinet commits. Restart and recover without clearing unrelated records, including edits from another tab.
- Compare initial cabinet loading at 50, 1,000 and 5,000 images. Measure IndexedDB reads, time to visible gallery, memory, long tasks and time to first readable page using both compact fixtures and realistic large scans. Evaluate loading only metadata at startup against the existing full-record read.


1. **Integrity and acquisition.** Protect active imports and waiting queues across tabs. Recover interrupted multi-store restores. Test aborts during stitching, quota errors and interrupted restore across databases. Retain recoverable originals. Add source diagnostics and adaptive per-host scheduling. Exercise authorized live sources separately from synthetic fixtures.
2. **Library and reading.** Add alternate editions, intelligent collections and reading history. Finish responsive navigation, accessibility, offline reading queues, trimming and touch testing. Preserve note, cover, bookmark and progress references across stitch and undo. Migrate chapter keys for saved arcs and volumes without guessing ambiguous matches. Test versioned migration including legacy chapters. Preserve intentional spread and vertical reading order.
3. **Studio and archives.** Add contact-sheet editing, reversible reorder, replacement, insert, crop, rotate and horizontal joins. Improve seam analysis, quality reports and page classification with a labelled corpus. Add custom front/back matter, export presets, printable dimensions, export history, PDF import. Evaluate and adopt suitable streaming ZIP64 implementation. Benchmark memory and verify independent readback of large outputs. Add incremental backup.
4. **Desktop.** Compare Tauri and Electron on the actual importer, reader and background job under the same hardware conditions. Produce a local Windows test build with direct-to-disk originals, selectable drives, in-place indexing, watched folders, background transfers, notifications, installer and recovery. Keep browser compatibility. Evaluate optional personal server sync separately.
5. **Intelligence.** Evaluate established local OCR and visual retrieval on licensed multilingual illustrated fixtures. Implement searchable text, highlighted hits, visual matching, edition comparison, spoiler-safe subject indexes and notebook references. Benchmark quality before any model integration. Preserve all original artwork and disclose generated derivatives.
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

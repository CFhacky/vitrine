# Vitrine development through 1.0

Development branch **codex/vitrine-collector-preview**, PR #1. Preserve main and all live cabinets. Each implementation pass should start from the current remote head, identify overlapping work, make isolated changes, test them, and update this record with the evidence. Use npm run verify (Node 22.16 and Chrome). Never commit generated outputs, installed packages, test profiles or collection data. Keep failures actionable and distinguish an untested feature from a working one.

## Working preview

- Collection recovery records source inventories, retries specific gaps after restart and retains suspected credits for review. Original files are kept. Transactional stitches can be reversed. Backups include hashes, notes, volumes, settings, held pages and reading state.
- Three themes, cover gallery and list, personal cover selection, reading spotlight, search, single pages, spreads, continuous reading and per-series preferences.
- Local CBZ/ZIP including ComicInfo and natural ordering. Volume Studio saves chapter assemblies, custom order, PDF chapter outlines, folder and CBZ output. Page notes and bookmarks support tags, search, cross-chapter navigation and Markdown export.

## Next independent tasks

1. **Integrity and acquisition.** Build a visible Verify Cabinet report and repair workflow. Compare original placements, missing blobs, corrupt images, stale bookmarks, duplicates, hidden pages and orphaned records. Test aborts during stitching, quota errors and interrupted restore across databases. Retain recoverable originals. Add resumable queue management, preview, source diagnostics and adaptive per-host scheduling. Exercise authorized live sources separately from synthetic fixtures.
2. **Library and reading.** Add editable metadata, alternate editions, volumes, arcs, intelligent collections and reading history. Finish responsive navigation, accessibility, offline queues, zoom, trimming and touch testing. Ensure 12.10 and 12.1 can be selected independently in range controls. Test versioned migration including legacy chapters. Preserve intentional spread and vertical reading order.
3. **Studio and archives.** Add contact-sheet editing, reversible reorder, replacement, insert, crop, rotate and horizontal joins. Improve seam analysis, quality reports and page classification with a labelled corpus. Add custom front/back matter, export presets, printable dimensions, export history, PDF import and directory import. Evaluate and adopt suitable streaming ZIP64 implementation. Benchmark memory and verify independent readback of large outputs. Add incremental backup.
4. **Desktop.** Compare Tauri and Electron on the actual importer, reader and background job under the same hardware conditions. Produce a local Windows test build with direct-to-disk originals, selectable drives, in-place indexing, watched folders, background transfers, notifications, installer and recovery. Keep browser compatibility. Evaluate optional personal server sync separately.
5. **Intelligence.** Evaluate established local OCR and visual retrieval on licensed multilingual illustrated fixtures. Implement searchable text, highlighted hits, visual matching, edition comparison, spoiler-safe subject indexes and notebook references. Benchmark quality before any model integration. Preserve all original artwork and disclose generated derivatives.
6. **1.0 candidate.** Verify large-library startup, latency and memory, accessibility, privacy and local-only defaults, clean installs, backup recovery, upgrade/rollback, compatibility and documentation. Recheck boundaries with independent review. No live migration, merge, deployment or public release without separate authorization.

## Evidence ledger

- Initial preview 88e9b3d. Typecheck, 61 tests, production build and two offline Chrome suites. Seven widths, interrupted jobs and fresh-profile restore of 144 image hashes.
- Collector tools pass, 2026-12-30. npm run verify passed with 71 tests, production build and four Chrome suites covering import recovery, gallery, Studio, archive readback and notebook. Verified a reversed two-chapter CBZ in a separate cabinet with all 12 SHA-256 digests unchanged, and restored saved assemblies and notes in the 144-page backup test. PDF test resolves bookmarks to physical pages. Browser fixtures use generated pages and mocked remote acquisition. Build warnings include chunk size and library directives. No claim of live-source coverage, large-library acceptance, native installer readiness or final release.

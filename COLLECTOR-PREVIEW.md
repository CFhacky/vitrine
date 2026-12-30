# Vitrine collector preview

## Try it on Windows

Extract this branch into its own folder. With Node 22.16 and npm installed, run **preview-vitrine.bat**. On first use it installs the pinned dependencies. The local Vite server listens on 127.0.0.1 port 18264. Close its console when finished.

This preview opens a separate browser origin. An empty collection on first launch is expected. Your old library remains at its existing address in the original browser profile. Do not point the preview at a live cabinet. Use sample files or a copy.

## What to try

1. Import a chapter or local pictures. A failed page appears in Incomplete imports. Reopen the preview and retry to request missing images. Held for review lets you inspect and restore suspected credits.
2. Choose a title, open a chapter row, select one page and set a custom cover. Switch between gallery and list. Try Archive, Midnight and Monochrome.
3. In **Reading settings**, try **Single page**, **Facing pages** and **Continuous** under **Layout**. Inspect and bookmark a page. Return to the library and resume.
4. Open **Cabinet backup** using the database icon. Choose **Download backup**, then select the downloaded file under **Verify a trusted backup**. Restore only into an empty cabinet in a fresh profile. Backups contain private source URLs, settings, hidden pages and stored files in plaintext. Only open trusted backups. Close other tabs before restoring.
5. Export selected chapters. Direct folder writes create a new subfolder. A requested browser download does not prove that a file was written. Classic ZIP limits are checked before packing. For large collections use Stream ZIP64 in supported browsers, choose a folder or use smaller batches. For split PDFs, **Stream PDF ZIP64** writes one PDF at a time. Allow room for an additional temporary copy of the output. Failed selection exports keep the error in the dialog. Free space or choose another destination and retry. Check the saved archive with a ZIP64 reader before deleting anything.

## Check a collection

Open the database icon and select **Verify cabinet**. The check reconciles visible pages, retained originals and hidden pages against recorded source inventories. It decodes stored images, compares available checksums, and flags stale bookmarks and repeated placements. Older images that predate checksums are counted separately. Verification itself makes no changes. If a previously indexed remote chapter has a missing page, choose Repair missing pages. Vitrine compares the source address and ordered image inventory before fetching missing images. A source change stops the repair. Existing corrupt files require separate recovery.

## Waiting imports and reading

Queue a URL or selected releases while another tab is importing in the same browser profile. Wait for the entry to appear before closing the tab. Each request keeps its range. You can move or remove waiting entries. One tab downloads at a time. Stop pauses the queue. If the owner closes during discovery, choose **Resume queue** in another tab. After an interruption check **Incomplete imports** for journaled chapters too. Use a secure context with Web Locks and allow site storage. Restore requires an empty queue and no active imports.

To enlarge the page image, use **Zoom in** and **Zoom out** in **Reading settings**. With the panel closed, press `+` or `-` to change zoom by 25 percentage points at a time, from 100% to 400%. Press `0` to reset or hold Shift with the arrow keys to pan. For 200% page zoom, press `0` and then `+` four times. Use your browser’s zoom controls to enlarge the menus too.

## Collector tools

Drop a CBZ or ZIP onto the library, or choose Files. Use one series per archive. The current limits are 256 MiB per book, 4,096 entries, 32 MiB and 48 megapixels per image. Studio lets you name a volume, add chapters, change order and save the assembly. Export a combined PDF with chapter bookmarks or use Save files to create a CBZ. In the reader, open Notebook to write and tag a note, jump to another page or export Markdown. Saved volumes and notes are included in the private cabinet backup.

## Choose releases and folders

Enter a chapter address and use Preview releases. From and To accept printed identifiers such as 12.1, 12.10, 12B, Prologue 1 or Extra 2. An empty From begins at the pasted release. Select just the chapters you want. The preview reads a source list, with up to 500 releases per batch. It does not fetch page images. The completed flag comes from import history and can be stale. Use Verify cabinet to check for missing pages.

If a tab closes before discovery finishes, open Waiting imports and resume. An offline discovery pauses the queue. Requests persist only when the browser allows local storage. Keep other tabs closed during a restore.

Use the folder picker for local image trees. Review names, layout and selected chapters before saving. Limits are 4,096 files, 256 MiB per selected batch and 32 MiB or 48 megapixels per image. Original files on disk stay unchanged.

## Organize and repair

Open a series to enter alternate title, author, artist, status, tags and notes. Name an arc by selecting chapters or a range. The same chapter can appear in multiple arcs without copying its pages. Search for an author or arc from the library. Series details are included in new backups.

When opening a backup, Vitrine checks saved reading settings, notes, story arcs, volumes and import queue entries before enabling restore. A rejected backup leaves the destination unchanged.

Run Verify cabinet before replacing damaged images. A replacement keeps the same page ID and retains the previous bytes for undo. Retained versions consume storage and are included in backups. Keep an independent backup on another drive. A malformed record may require manual recovery.

## Stitching and recovery

After joining split pages, open **Notebook** and use **Note location** to edit the joined page, top original or bottom original independently. Each note keeps its ID. The reader bookmark button reflects all bookmarks on the displayed image. Turning it off removes those bookmarks together and keeps the notes. Undo immediately or choose **Restore split originals** after reopening. A note written for the whole join appears under **Previous join** on the top original. A cover or resume point set on the whole join also returns to that page. References to either original return to their own pages.

Restore requires a secure context with Web Locks, such as the local preview in Chrome. Keep the other tabs closed. If a restore is interrupted, reopen the same origin and profile. Vitrine checks for a committed cabinet before loading preferences. It keeps a completed restore or rolls back its pending journal rows and unchanged preference writes. Run **Verify cabinet** before continuing. If other edits remain, retry the backup in a fresh profile.

### If the library becomes unavailable

If the library database version changes during editing, Vitrine closes open dialogs, pauses editing and focuses the **Library unavailable** notice. Close the other Vitrine tabs. Keep the original browser profile and **do not clear site data**.

- If the notice says the library needs a newer Vitrine, update Vitrine before reloading.
- If Vitrine cannot open the library or check an interrupted restore, check storage permissions and available space first.
- If the restore checkpoint is unreadable, Vitrine keeps it and leaves the editor closed. Keep the original profile intact and test a verified backup in a separate, empty profile.

When you’re ready to retry, press Tab from the notice to reach **Reload Vitrine**, then press Enter.

## Reproduce the checks

Run **npm ci** then **npm run verify** from the repository root. This runs TypeScript, library, server, desktop, OCR and launcher tests, the production build and nineteen Playwright suites. The last suite starts a temporary loopback server and checks for unexpected requests during local import, reload, backup and verification. The browser suites need installed Chrome or VITRINE_BROWSER=chromium with Playwright Chromium installed. They render the real cabinet against synthetic pages and mocked acquisition responses, without reading your browser profile.

The import suite covers explicit page errors, truncated streams, reload, targeted retry and persistent quarantine. The library suite checks seven widths, full chapters after search, cancellation, custom covers and a 144-page backup round trip with page hashes.

The stitch suite aborts an IndexedDB write and compares original hashes, then checks immediate undo and restoration after reload. The restore suite closes a tab at three write boundaries, preserves concurrent edits, and retries an interrupted rollback.

For a separate startup benchmark run `node scripts/startup-browser.mjs 1000 compact`. Choose 50, 1000 or 5000 pages, and compact (240×360 JPEGs), scan (1600×2400 synthetic pages with repeated panel patterns) or mixed (varied aspect ratios). Allow several GiB of free disk space for 5000 scans. A temporary profile restarts three times for smaller fixtures and five times at 5000 pages. The gallery and reader timings include image decoding and two frame callbacks. The reader opens automatically after the first cover is ready. Heap measures JavaScript only. Browser launch, network requests and server rendering are excluded. The OS file cache may remain warm.

Set VITRINE_PAGES=5000 to run the larger benchmark with 100 titles and five browser restarts.

New notes default to an original page. Choose **Joined page** for a note about the full image. To recover a missing note, open its intended page and select **Notebook**. Choose the entry marked **Link to this page** or an unavailable bookmark. Confirm only if you recognize the destination. All references to the missing ID follow that page. Choose the relinked location and **Remove manual link** to reverse this. Split joined originals first if the link belongs to an embedded page.

## Arrange and print a volume

In Studio, choose **Pages** on a chapter. Move a page earlier, later or to a position. Undo recent moves or return to library order. Apply the order and save the volume. Original files keep their library order. If the inventory changes, reopen the contact sheet to review it before exporting. PDF output defaults to the image dimensions. Choose A4, A5, A6, ISO B5, ISO B6, US Letter, Digest (5.5 × 8.5 inches) or Trade (6 × 9 inches), then set orientation and margins. Choose the binding edge and extra gutter for facing sheets. Check a printed sample at actual size. Check the estimated resolution before sending an export to a printer.

## Limits

Imports resume on request. Inventory completeness refers to pages reported by the source. Earlier lost pages or pixels cannot be recovered from the old database alone. Series-scoped block rules replace automatic global matching. Existing global rules are retained separately and inactive.

The preview has no automatic migration, native installer or background daemon. Print presets and layout controls are experimental. Large ZIP supports selected ZIP64 imports. OCR runs one page at a time. Visual comparison searches a chapter on demand. Live source compatibility, power loss during restoration and very large cabinets need further testing. Test copies before replacing a working installation.

## Incremental backup and recovery

Download a full backup and verify the .vitrine file in **Cabinet backup**. After making changes, verify that same full file and select **Download incremental backup**. Keep the original full file and the new .vitrine-delta together. The update records the current state, including deletions. It omits image bytes already in the full file. Each update needs its matching full file only. The backup index is limited to 64 MiB per file, excluding image bytes. Both files contain unencrypted private information.

In a fresh profile, verify the full file, then select the update under **Verify an incremental backup**. Check the page and hidden image counts. Look for **Verified incremental backup**. If the result says **Backup contains source mismatches**, keep any older copies and read the checksum warning before deciding whether to restore. **Restore into empty cabinet** uses the older state if you have selected only the full file. Make a new full backup periodically, especially after large imports.

## Reading and publishing

Use **Smart collection** in the gallery to narrow the shelves. **Reading history** reopens recent pages. **Read later** orders chapters already on this device across series. A chapter without its saved page anchor needs review. **Trim margins** hides up to 12% per edge on supported browsers. Press T to compare the untrimmed page.

Studio crops the original pixel margins before applying quarter turns. Cropped or rotated exports are still images, even for animated originals. Run **Check pages** to review problems before export. Archive metadata omits source addresses by default. Opting in includes web paths for that export. Check names, paths and embedded image metadata before sharing.

**Stream ZIP64** writes directly to a file in browsers with a save picker. Use it for large sets after checking the destination reader. Smaller sets can use the classic ZIP or CBZ download. Use **Large ZIP** for ZIP64 input. The regular Files importer expects a classic archive.

## Editions, PDF books and publishing

Link alternate editions in series details. Each edition keeps its own pages and progress. Review unresolved chapters in saved arcs and Studio assemblies before exporting. Relink them manually when more than one chapter could match.

Choose a local, unencrypted PDF up to 128 MiB and 300 pages. Vitrine renders PNGs at up to twice the page dimensions, 12 megapixels and 6,000 pixels per side. Limits are 32 MiB per render and 256 MiB combined. Annotations and interactive forms are excluded. Check unusual fonts and artwork against your original. **Keep your own PDF.** Use Original PDFs in the backup panel to recover the source. Deleting a rendered page keeps the complete original while another page remains. Removing the last page can remove the attachment. Keep a separate copy.

Studio can add a front and back page of text rendered as images using local fonts. Export history keeps up to 50 entries, can be cleared and is included in backups. Check the downloads folder for requested downloads.

## Search page text

In the reader choose **Search page text**. New PDF imports can supply searchable text automatically. For a verified image without text, choose **Recognize this page** to run the bundled English model locally. Recognition can be cancelled. Search across saved pages and preview highlighted lines or words before jumping. A new image checksum hides old results.

Recognition is approximate. Check quotations against the page. Text, including potentially hidden PDF content, stays with the private cabinet and travels in backups. OCR accepts images up to 48 megapixels, reducing them to at most 8 megapixels and 3,000 pixels per side. Search retains up to 5,000 regions per page and 512 characters per region.

In Studio's contact sheet, join adjacent pages horizontally and choose reading direction. The output uses one page for the pair. Split the pair to return to separate pages. The original images stay unchanged.

## Compare and review

Open linked editions from series details to align two chapters manually. Compare side by side or adjust the opacity of an overlay. Turning pages here does not advance your reading progress. In **Search page text**, clear the query to browse **Notebook subjects** by tag. Read-through scope includes the current page and visited earlier pages in this series. Library-wide search may reveal later content.

Use **Review seams** before stitching to inspect adjacent edges at full resolution. Uniform margins can be inconclusive. In Studio, insert or replace pages from another chapter of the same series. Keep donor pages in the library and resolve missing placements before exporting.

If a queued address appears twice after restoring an older backup, check the selected releases and position before removing it. A stale button may no longer apply after another tab changes the queue. Review the current list before retrying.

If a source changes its page count or ordering during recovery, Vitrine keeps the recorded inventory. Choose Retry when the original returns. A busy host may temporarily pause imports. Allow time before retrying.

## Large archives

Choose **Large ZIP** for a single-volume unencrypted ZIP or CBZ up to 8 GiB including ZIP64. The directory must fit in 8 MiB with at most 4,096 entries. Choose chapters totalling up to 256 MiB per import. Deselect all, tick the chapters you want, check their order and preview a page. Reopen the same file to import another batch using the same title. A single chapter over the batch limit must be split first. Only selected images are checked. A successful partial import does not verify the rest of the archive.

## Print checks

In Studio choose **Check pages** to review colour, transparency, low contrast and possible blank sheets. Inspect the original before changing the assembly. For duplex printing, choose the binding side and extra inner margin. Check the first two sheets in the exported PDF to confirm the alternating gutter. The browser preview has no desktop installer or automatic folder monitoring.

In a linked edition comparison, choose **Find similar pages** to search the second chapter for layouts resembling the first image. Review up to five suggestions. A smaller distance indicates a closer layout. Similar borders and panels can produce incorrect matches. Choose a suggestion to move the comparison without changing reading history. While you compare the same chapter, Vitrine keeps small layout samples for up to 512 pages in memory to speed up repeated searches. Repairing a page or undoing a repair clears the affected suggestions. Closing the comparison discards the index. Nothing is written to your collection.

PDF progress can be cancelled during page preparation. Wait for the current operation to finish. Once the file is handed off to the browser, use the browser download controls.

## Browser compatibility and recovery

Use current desktop Chrome for the preview. Firefox has partial fixture coverage only. **Avoid WebKit for collection work.** Automated retests passed OCR, highlights and original PDF downloads after fixes. Long-term storage and device testing are still incomplete. Do not use a private browsing window for persistent storage. This preview does not migrate your old cabinet automatically.

During folder export, cancelling may leave files already written to the new folder. Inspect it before retrying into a separate folder. A failed or cancelled job does not mark the volume as exported. ZIP64 streaming requires file picker support. Classic ZIP and CBZ still assemble a final download in memory.

If a restore reports that it rolled back after running out of space, keep your backup files. Free space or use an empty browser profile and verify the same files again. For an incremental restore, select the full backup first. Avoid clearing a profile that contains your only copy.

Reading settings keeps keyboard focus inside the panel. Use Done or Escape to return to the settings button. Reader shortcuts resume after closing the panel.

A backup can faithfully preserve a page that was already damaged. Before restoring, check for original checksum warnings, including hidden images and pages inside a spread. Keep older backups if you see a mismatch. Pages without an original checksum can only be checked against the saved archive. Verification and restore keep the dialog open while busy.

PDF import can be stopped while loading a page or extracting text. When you delete the page holding the original PDF, Vitrine checks the receiving page before moving the attachment. If another tab changes that page, reload and review the book before trying again.

Choose **Stop backup** while preparing or verifying a backup to cancel before download or restore. The current file read or checksum may take time to finish. Progress counts file parts, including hidden pages and originals. Wait for the final result before closing the panel. Once the download starts, use your browser’s download controls.

**Cabinet backup → Original PDFs** includes PDFs whose last page is held for review. Save a copy there without releasing the page into the library. Refresh the tab first if another window changed held pages.

## Optional OCR languages

In **Search page text**, open **OCR language** on a page with no text layer. English is bundled. For French or Spanish, select the uncompressed fra.traineddata or spa.traineddata file from tessdata_fast 4.1.0. Wait for the verified language name before starting. The preview checks the file contents and retains a temporary copy so recognition can finish if the drive disconnects. Other model versions are refused. Choose **Use English** to clear the file, or close search. Only the recognized text and positions are saved with the page. Proofread names and accents against the image. If another tab saves text for the same page first, reload to see that result. Cancellation stops an unfinished save. A completed save remains searchable.

If a held page and a visible page share a source address, move the visible page to another shelf before retrying Restore. The review queue keeps the held copy until the restore adds its own page.

## Saving large PDFs

If **PDF ready** appears after a long render, press Enter on **Choose where to save** to open the picker. Cancelling discards the prepared PDF without adding an export history entry. If a chosen file fails, check permissions and free space before retrying. Browsers without a picker use a normal download.

### Split a large PDF job

Select chapters and open **PDF**. Choose **One PDF per chapter (ZIP)** or **Split every 10 chapters (ZIP)**. In a browser with a local save picker, **Stream PDF ZIP64** asks for a file before rendering and writes each completed part in turn. If you see **Choose ZIP64 destination** after confirming an incomplete import, select **Choose where to save**. The destination reader must support ZIP64. **Export PDF** still builds a classic ZIP for download. Choose smaller batches when individual chapters are too large to render comfortably.

Choose a new destination with space for the whole archive. Replacing a file can temporarily require space for both copies. If a write is interrupted, inspect the destination, keep the previous copy and retry with fewer chapters or a new file on a drive with more space. Only a completed direct write appears as saved in export history. A failed write never starts a second download automatically.

### Local launch and browser checks

The normal developer server binds to IPv4 loopback. The existing Windows launcher uses localhost on port 8080 and checks the response before opening a browser. This check can catch an unrelated server or redirect. It does not authenticate the server. The preview stays on its separate address and port. Changing from localhost to 127.0.0.1 changes the browser storage origin even on the same port.

To test isolated samples, run `node --test scripts/start-check.test.mjs` and `VITRINE_BROWSER=chromium node scripts/privacy-browser.mjs` from a disposable checkout. The privacy check starts a temporary loopback server. For ZIP64 offset testing, use `VITRINE_BROWSER=chromium node scripts/book-browser.mjs --sparse` with Python 3 and a sparse filesystem. This checks selection past 4 GiB using zero padding. Use the separate `--large` case for physical writes on a test drive with 6 GiB free.

Remote imports send the requested address to its destination, including its query. The separate Referer header omits query strings and fragments. It can include the chapter path for the same origin. Other origins receive at most the source origin. A request from an HTTPS chapter to an HTTP image omits the header. An image provider requiring the full chapter address may refuse the request. Try an authorized local file in that case.

### Earlier backups and repeated imports

Restore an older backup into an empty cabinet in a disposable profile. Older archives may omit settings introduced later. Vitrine leaves those settings and notebooks in place. A setting explicitly cleared in the archive is also cleared on restore. Both the full backup and any incremental update must pass verification.

When adding chapters from a ZIP, reuse the original filename and title for the same edition. A matching image with different chapter paths or credits may belong to another edition. If the preview reports a conflict, inspect the saved page notes and credits before choosing a separate series name. Manual edits can also cause this warning.

## Comparing editions and reopening research

Focus the compared pages and use Left or Right to step through both editions. Adjust opacity with the slider. Visual suggestions check cropped margins. Confirm the artwork yourself before changing page alignment. Repeated panels can look alike.

The notebook initially shows up to 24 results. **Show more notes and bookmarks** reveals the next group. Markdown export includes the entire filtered result. Expand a subject to see its references. Closing it hides revealed text previews.

Page turns merge changes already saved by another tab, including bookmarks, exports and reading positions in other chapters. A bookmark alone leaves a newer resume point intact. If storage temporarily refuses a save, keep the tab open and try another edit after freeing space. Unsaved changes in memory cannot survive closing the tab. Avoid simultaneous edits to the same page.

If a progress save fails, the reader warns you above the page controls. After freeing space and turning a page, wait for **Reading progress saved** before reloading. The offline desktop catalog and renderer remain test prototypes.

## If a backup stops because something changed

Vitrine can stop a backup if you move a page out of **Held for review**, change reader settings or edit the import queue while it prepares the file. No partial file is offered. Let edits finish in every Vitrine tab, then try the download again. For an incremental backup, keep the verified full file selected. Verify both files together before relying on the new copy.

## Testing the offline reader

These are disposable development fixtures. They generate their own images and do not open your cabinet. The offline preview is separate from the normal web reader.

- Run `VITRINE_BROWSER=chromium npm run test:recovery` for a separate recovery drill. Repeat with `firefox` and `webkit`. The fixtures check restored and repeated queue items, stale tabs, interrupted restoration on startup, repeated profile restarts, repaired originals and stitch history. The regular Chromium suite also interrupts a queued chapter during a storage upgrade and verifies the missing pages after restart.
- Run `VITRINE_BROWSER=chromium VITRINE_VISUAL_PAGES=512 npm run test:reader` for the reader checks. Select `firefox` or `webkit` for the other Playwright engines. The quota case fills only an isolated browser profile. It checks the failure message, frees space and verifies the bookmark and reading position after reload.
- With an existing Linux Electron executable, run `node scripts/electron-reader.mjs /absolute/path/to/electron`. The launcher builds a temporary app with its own profile. The host copies synthetic pages and records a linked page, removes the source folder and checks what the reader can still display. It corrupts a disposable managed copy to verify the error and retry path. In two more processes with separate browser profiles it verifies a moved recovery copy without the original catalog, saves an independent position and checks the next launch displays the expected chapter and pixel. The launcher removes the temporary directory when it exits.
- To exercise the catalog and queue under the same Electron runtime, run `ELECTRON_RUN_AS_NODE=1 /absolute/path/to/electron --experimental-strip-types --test --test-concurrency=1 src/desktop/*.test.ts`.

Use Page Up and Page Down to turn pages, [ and ] to change chapters, or enter a page number and choose Go. Horizontal arrows follow the reading direction. Escape closes the preview.

- **Source required** appears when you jump directly to a linked page. Ordinary page turns skip these pages and report how many were skipped. The offline preview reads managed copies only. To check a linked image, reconnect the original drive and open the native catalog with its original input folder.
- **Page unavailable** means the preview could not read a managed copy. Check that copy, then choose **Retry page** to try the same position again.

The Electron check runs offscreen on Linux. It does not install a desktop app, test a Windows drive, or settle the choice of native shell.

Press **?** to open keyboard help. Escape returns to reading. For a tall page, choose **Fit width** and use Shift with Up or Down to pan. **Fit page** shows the whole page again. The next page starts at the top. Changing the fit keeps the original pixels.

The experimental Electron host saves the last successfully displayed managed page in a local marker beside the catalog. Adding earlier pages keeps the same destination. If the catalog or page was replaced, or the marker cannot be read, the preview warns you and allows reading from the beginning without updating the marker. Damaged copies and disconnected references do not advance progress. The marker is specific to this catalog and is outside browser backups. The fixture exercises these paths with synthetic inputs.

The first save creates an empty `.vitrine-resume-v1.lock` file beside the marker. Leave it in place. Two cooperating hosts use it to prevent a late save from overwriting another window’s progress. If the preview reports a save problem, close the other window and reopen the book to check the position. A partial page turn cannot advance the bookmark.

## Which recovery copy to test

Use generated inputs and separate destinations. Keep the original until a fresh profile or a second catalog has opened the copy and you have checked the pages. All three formats can contain private information.

| Operation | Contents | What you still need |
| --- | --- | --- |
| Cabinet backup | Browser collection, held images, import records, preferences and reading state | The matching verified full backup for each incremental update |
| Desktop transfer to a clean preview | Latest image per path in natural reading order, with hashes and relative names | The source drive for referenced pages during export. Keep the native catalog for older revisions and jobs |
| Native recovery snapshot | Separate SQLite catalog, managed images across all revisions, source binding, reference records and pending copy requests | The original input volume for reference bytes and pending work. The host bookmark stays with the original catalog |

The last two are developer fixtures. Run the following from a disposable checkout on Node 22.16 with dependencies installed.

```sh
node --experimental-strip-types --test src/desktop/catalog-snapshot.test.ts src/desktop/snapshot-staging.test.ts
node --experimental-strip-types --test src/desktop/transfer.test.ts
```

The native host calls `snapshot(parent)` on the open library. Use a private backup folder outside both managed storage and source images. The host creates a separate directory for each attempt. A completed snapshot has its own `catalog.sqlite` and `objects` directory. Use a local destination with hard-link support and space for all managed revisions, including replaced pages.

If space or a quota runs out, keep the original. Check the destination's free space and account quota, then retry in a fresh directory. Do not move individual files between attempts. A folder with only `.pending.sqlite` and `objects` is incomplete. Never rename the pending file or remove another worker's staging files.

A process can exit just after creating `catalog.sqlite`, leaving both index names in the folder. Open only the folder through the host. Keep the staging file untouched until all workers have stopped and you have verified the copy. If the host reported a write or flush failure, retry even if the index is visible.

For a recovery drill, disconnect the source and open the returned directory without specifying an input folder. Read both a current and a replaced managed page. Reconnect the original input after validating the offline copy. Check the queue and references before resuming work. Creating the copy leaves the original queue intact. Only resume a given job in one catalog. If the snapshot reports a problem with the catalog version, source binding or queue, keep the original catalog and its source. Reopen the correct library and check the pending jobs. A disconnected reference still requires its original source even when the snapshot passes. The host requires hard-link support. Windows, removable media and actual power failure remain untested.

### Verify a detached desktop snapshot

A newly created snapshot contains a standalone catalog. Verification can run on a read-only volume. The verifier rejects catalog paths or job keys over 128 KiB in SQLite storage, embedded null characters and invalid prior revisions. If verification fails, keep the source and the entire snapshot intact. Do not delete SQLite side files to make a check pass.

Before opening the copy, keep the `catalogDigest` returned by `snapshot(parent)` somewhere separate. It identifies the exact catalog and its list of original image hashes. Move the whole folder together. With the source disconnected and all writers closed, run this command in the development checkout, supplying the folder and the saved digest.

```sh
node --experimental-strip-types scripts/verify-snapshot.mjs "path/to/snapshot" "saved-64-character-digest"
```

Check for `"verified":true` and a zero exit status. The tool checks the closed catalog and each unique managed image, including earlier revisions. It prints counts only. `references` counts linked revisions and `queued` counts queued pages. Neither count means those external bytes were copied. A digest kept beside a modified catalog cannot prove who made it.

If the check fails, retain both copies. An opened catalog may have SQLite recovery files. Leave them intact. Retry on a fresh detached snapshot with its own saved digest. This check never opens the source drive, repairs images or runs pending jobs.

## Repeat storage checks

To test an isolated Playwright profile across 25 launches, run `VITRINE_BROWSER=webkit node scripts/restore-browser.mjs --cycles=24`. The first 12 edits add tags to 24 sample pages. The next 12 change individual notes. Every restart checks the original images and the edits, then verifies a full and incremental backup together. For a separate repair test use `--repair-cycles=12`. Both commands use temporary profiles and remove them afterward.

## Check that a restored copy is independent

In a development checkout with Node 22.16 and Playwright Chromium installed, run `VITRINE_BROWSER=chromium node --experimental-strip-types scripts/restore-browser.mjs --profile=96`. Use a smaller count such as 4 for a quick check. The test creates temporary files and separate browser profiles. It removes its own backup files after verification and before restoring, then restarts the browser and compares each saved page and the selected theme. It never needs your collection. The incremental case replaces the first page and changes the theme.

The Linux Chromium result includes sampled browser process memory in KiB. The Firefox and WebKit runs check the same images without reporting process memory. This fixture covers loss of access after verification. Keep your own backup media connected during verification and keep your original files until you have checked the restored copy.

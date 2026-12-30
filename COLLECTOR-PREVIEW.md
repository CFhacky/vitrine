# Vitrine collector preview

## Try it on Windows

Extract this branch into its own folder. With Node 22.16 and npm installed, run **preview-vitrine.bat**. On first use it installs the pinned dependencies. The local Vite server listens on 127.0.0.1 port 18264. Close its console when finished.

This preview opens a separate browser origin. An empty collection on first launch is expected. Your old library remains at its existing address in the original browser profile. Do not point the preview at a live cabinet. Use sample files or a copy.

## Upgrade and rollback

Use a disposable browser profile. If you already have a preview library, first close other tabs and preserve a complete verified backup and a closed copy of the original profile. Open only the copy with this build. The first time it sees a version 1 library, it pauses editing. Close the tab to stay on version 1. **Upgrade this copy** adds a version 2 marker without rewriting images. Older versions cannot reopen the upgraded library. Keep the original copy untouched. For rollback, open that original profile with its matching older build. New edits stay in the upgraded profile.

Backups with text attached to earlier image revisions now use vitrine-2 or vitrine-delta-2. Older readers refuse these archives. Retain the corresponding full backup for each incremental file. The new reader accepts earlier archives. This preview has no installer or automated downgrade.

## Optional offline checkout check

From the checkout in PowerShell or a Linux shell, run `node --no-warnings scripts/desktop-preflight.mjs`. It uses an in-memory SQLite database and reads only project package metadata and file information. It does not install dependencies, load add-ons, start a server or open a cabinet. Electron is optional.

Look for `"ok":true` and exit code 0. A false `runtime` means the Node version or required APIs need attention. Use Node 22.16 or later. The `build` and `bindings` lists flag missing files, unexpected entries and version mismatches. A fresh checkout can report missing packages before setup. Windows checks the MSVC packages for the current Node architecture. Linux lists GNU and musl separately. Only the set matching the current Node runtime counts. If `requiredBinding` is null, the check could not identify a supported runtime and exits with code 1. Actual binary compatibility, drive permissions and startup still need separate tests.

## What to try

1. Import a chapter or local pictures. Look for failed chapters in **Incomplete imports**. Choose **Retry** beside the chapter to request missing images. Held for review lets you inspect and restore suspected credits.
2. Choose a title, open a chapter row, select one page and set a custom cover. Switch between gallery and list. Try Archive, Midnight and Monochrome.
3. In **Reading settings**, try **Single page**, **Facing pages** and **Continuous** under **Layout**. Inspect and bookmark a page. Return to the library and resume.
4. Open **Cabinet backup** using the database icon. Choose **Download backup**, then select the downloaded file under **Verify a trusted backup**. Restore only into an empty cabinet in a fresh profile. Backups contain private source URLs, settings, hidden pages and stored files in plaintext. Only open trusted backups. Close other tabs before restoring.
5. Export selected chapters. Direct folder writes create a new subfolder. A requested browser download does not prove that a file was written. Classic ZIP limits are checked before packing. For large collections use Stream ZIP64 in supported browsers, choose a folder or use smaller batches. For split PDFs, **Stream PDF ZIP64** writes one PDF at a time. Allow room for an additional temporary copy of the output. Failed selection exports keep the error in the dialog. Free space or choose another destination and retry. Check the saved archive with a ZIP64 reader before deleting anything.

## Find an edition and resume reading

1. In **Gallery view**, choose a **Smart collection** such as **In progress**. Open a cover with Enter. **All series** returns to that cover, or to the collection picker if the title has left the filter.
2. Press `/` outside a text field to focus **Filter chapters**. Try `edition:hardcover`, `author:lucia` or `arc:harbour` using words from your own **Series details**. In a result, follow **Other editions** to open the linked title and clear the filter. **Clear search** returns focus to the field.
3. Choose **Read** beside a chapter. **Library** returns to the opener when available. **Reading history** reopens a recent page. Use **Read later** to arrange chapters across series. Check entries marked **Unavailable** before relying on that order.

## Read with the keyboard

Press `F1` for **Keys**. Close open dialogs before using reader shortcuts. If the **Page** slider has focus, press Escape to return to the reading area.

| Task | In the browser reader |
| --- | --- |
| Turn pages | Page Down advances and Page Up goes back. Left and Right follow **Direction**. Home and End jump to the first and last page of the chapter. |
| Change chapters | Press `[` for the previous chapter or `]` for the next. |
| Enlarge artwork | Use `+` or `-` to zoom from 100% to 400% in steps of 25 percentage points. Press `0` to reset. Hold Shift with an arrow key to pan. Use browser zoom for larger menus. |
| Inspect or bookmark | Press `I` to inspect the current image or `B` to toggle its bookmark. |
| Recover hidden controls | Press `H` to hide or show controls. Escape reveals hidden controls first. With controls visible and the reading area focused, Escape returns to the library. |

In **Reading settings**, choose **Facing pages** to pair adjacent portrait pages. Select **Cover alone** to start with a single sheet. Use **Continuous** for vertical scrolling. On supported browsers, **Trim margins** hides up to 12% per edge. Choose **Done** or press Escape to return to the settings button, then press `T` to compare trimmed and full artwork.

On a narrow screen, **Reading settings** contains the zoom controls. If you turn the device while a toolbar zoom button has focus and the toolbar shrinks, press Enter to open **Reading settings** and continue at the same zoom.

## Check a collection

Open the database icon and select **Verify cabinet**. The check reconciles visible pages, retained originals and hidden pages against recorded source inventories. It decodes stored images, compares available checksums, and flags stale bookmarks and repeated placements. Older images that predate checksums are counted separately. Verification itself makes no changes. If a previously indexed remote chapter has a missing page, choose Repair missing pages. Vitrine compares the source address and ordered image inventory before fetching missing images. A source change stops the repair. Existing corrupt files require separate recovery.

For a damaged image, find its series and page in the results. Select **Choose a local replacement** and check the filename before **Replace image**. **Cancel** returns to the same file picker. To reverse a change, expand **Image replacements** and use **Undo replacement**. Run **Verify cabinet** again. Retained versions take space and travel in backups. Keep an independent copy on another drive.

## Waiting imports

Queue a URL or selected releases while another tab is importing in the same browser profile. Wait for the entry to appear before closing the tab. Each request keeps its range. You can move or remove waiting entries. One tab downloads at a time. Stop pauses the queue. If the owner closes during discovery, choose **Resume queue** in another tab. After an interruption check **Incomplete imports** for journaled chapters too. Use a secure context with Web Locks and allow site storage. Restore requires an empty queue and no active imports.

Choose **Stop** to interrupt discovery or an active download. Wait for the stopped status before closing the tab. Completed batches stay in the cabinet. Retry the incomplete chapter to request the missing pages. If the page list or order has changed, check the source before retrying. A waiting request stays in the queue.

## Collector tools

Drop a CBZ or ZIP onto the library, or choose Files. Use one series per archive. The current limits are 256 MiB per book, 4,096 entries, 32 MiB and 48 megapixels per image. Studio lets you name a volume, add chapters, change order and save the assembly. Export a combined PDF with chapter bookmarks or use Save files to create a CBZ. In the reader, open Notebook to write and tag a note, jump to another page or export Markdown. Saved volumes and notes are included in the private cabinet backup.

## Choose releases and folders

Enter a chapter address and use Preview releases. From and To accept printed identifiers such as 12.1, 12.10, 12B, Prologue 1 or Extra 2. An empty From begins at the pasted release. Select just the chapters you want. The preview reads a source list, with up to 500 releases per batch. It does not fetch page images. The completed flag comes from import history and can be stale. Use Verify cabinet to check for missing pages.

If a tab closes before discovery finishes, open Waiting imports and resume. An offline discovery pauses the queue. Requests persist only when the browser allows local storage. Keep other tabs closed during a restore.

Use the folder picker for local image trees. Review names, layout and selected chapters before saving. Limits are 4,096 files, 256 MiB per selected batch and 32 MiB or 48 megapixels per image. Original files on disk stay unchanged.

## Organize and repair

Open a series to enter alternate title, author, artist, status, tags and notes. Name an arc by selecting chapters or a range. The same chapter can appear in multiple arcs without copying its pages. Search for an author or arc from the library. Series details are included in new backups.

When opening a backup, Vitrine checks saved reading settings, notes, story arcs, volumes and import queue entries before enabling restore. A rejected backup leaves the destination unchanged.

## Stitching and recovery

After joining split pages, open **Notebook** and use **Note location** to edit the joined page, top original or bottom original independently. Each note keeps its ID. The reader bookmark button reflects all bookmarks on the displayed image. Turning it off removes those bookmarks together and keeps the notes. Undo immediately or choose **Restore split originals** after reopening. A note written for the whole join appears under **Previous join** on the top original. A cover or resume point set on the whole join also returns to that page. References to either original return to their own pages.

New notes default to an original page. Choose **Joined page** for a note about the full image. To recover a missing note, open its intended page and select **Notebook**. Choose the entry marked **Link to this page** or an unavailable bookmark. Confirm only if you recognize the destination. All references to the missing ID follow that page. Choose the relinked location and **Remove manual link** to reverse this. Split joined originals first if the link belongs to an embedded page.

Restore requires a secure context with Web Locks, such as the local preview in Chrome. Keep the other tabs closed. If a restore is interrupted, reopen the same origin and profile. Vitrine checks for a committed cabinet before loading preferences. It keeps a completed restore or rolls back its pending journal rows and unchanged preference writes. Run **Verify cabinet** before continuing. If recovery fails, make storage space available and reload without clearing site data. If other edits remain, retry the backup in a fresh profile.

### If the library becomes unavailable

If the library database version changes during editing, Vitrine closes open dialogs, pauses editing and focuses the **Library unavailable** notice. Close the other Vitrine tabs. Keep the original browser profile and **do not clear site data**.

- If the notice says the library needs a newer Vitrine, update Vitrine before reloading.
- If Vitrine cannot open the library or check an interrupted restore, check storage permissions and available space first.
- If the restore checkpoint is unreadable, Vitrine keeps it and leaves the editor closed. Keep the original profile intact and test a verified backup in a separate, empty profile.

When you’re ready to retry, press Tab from the notice to reach **Reload Vitrine**, then press Enter.

## Reproduce the checks

From a disposable checkout on Node 22.16, run `npm ci` and then `npm run verify`. Verification includes TypeScript, automated tests, the production build and browser suites. The browser fixtures use synthetic data and separate profiles. The privacy check starts a temporary loopback server.

The default is installed Chrome. For bundled Chromium, run `npx playwright install chromium` after `npm ci`. Set `$env:VITRINE_BROWSER = "chromium"` in PowerShell or `export VITRINE_BROWSER=chromium` in a POSIX shell. Commands with variables before `node` or `npm` use POSIX syntax.

### Focused keyboard checks

Run these from the repository root. Check spoken announcements separately with a screen reader.

| Command | What to check |
| --- | --- |
| `node scripts/metadata-browser.mjs` | Filter by edition, reopen the same shelf and return to its cover at 200% text. |
| `node scripts/accessibility-browser.mjs` | With **Zoom in** focused, narrow the window. **Reading settings** should receive focus and expose one zoom group when opened. Observe the spoken zoom value. |
| `node scripts/notebook-browser.mjs --long-spread` | At 200% text, move the page slider between the first and last spreads using Home and End. Check both reading directions. |
| `node scripts/accessibility-browser.mjs --dialog-wraps` | Tab and Shift+Tab reveal the first and last controls in reader and Studio dialogs. |
| `node scripts/notebook-browser.mjs --forced-colors` | In Chromium, check the zoom limit and selected note location with forced colors and reduced motion. |
| `node scripts/audit-browser.mjs --backup-focus` | Read warnings on a short screen, cancel a replacement, verify an update and retry a failed import. |
| `node scripts/library-browser.mjs` | Check that flagged artwork can be reached and scrolled from the Studio review summary. |

For a screen reader check, add a chapter with at least three pages in **Studio**. Open **Pages**, select the third thumbnail and activate **Earlier** twice. Focus should stay on **Earlier** after the first move and switch to the first thumbnail after the second. Check that its name identifies original page 3. Activate **Undo** twice and confirm the original order and selection. Cancel the draft when finished.

### Import, recovery and performance checks

The import suite covers explicit page errors, truncated streams, reload, targeted retry and persistent quarantine. The library suite checks seven widths, full chapters after search, cancellation, custom covers and a 144-page backup round trip with page hashes.

For a slow connection test, run `VITRINE_BROWSER=chromium node scripts/queue-browser.mjs --stop-stream`. The test refuses two writes while the network is stalled. It checks that the second failure retains ten saved pages and that Retry requests only the other 50. In a separate chapter it stops a partial image over loopback, cancels four individual image responses and verifies that Retry requests only the four gaps. Run `VITRINE_BROWSER=chromium node scripts/stream-frames-browser.mjs --stress` to check fragmented 12 MiB images, malformed lengths and cancellation. This second check also runs on Firefox and WebKit.

The stitch suite aborts an IndexedDB write and compares original hashes, then checks immediate undo and restoration after reload. The restore suite closes a tab at three write boundaries, preserves concurrent edits, and retries an interrupted rollback.

For a separate startup benchmark run `node scripts/startup-browser.mjs 1000 compact`. Choose 50, 1000 or 5000 pages, and compact (240×360 JPEGs), scan (1600×2400 synthetic pages with repeated panel patterns) or mixed (varied aspect ratios). Allow several GiB of free disk space for 5000 scans. A temporary profile restarts three times for smaller fixtures and five times at 5000 pages. The gallery and reader timings include image decoding and two frame callbacks. The reader opens automatically after the first cover is ready. Heap measures JavaScript only. Browser launch, network requests and server rendering are excluded. The OS file cache may remain warm.

For 100 synthetic titles and five restarts use `node scripts/startup-browser.mjs 5000 compact`. An explicit page count takes priority over `VITRINE_PAGES`.

## Arrange and print a volume

In Studio, choose **Pages** on a chapter. Move a page earlier, later or to a position. Undo recent moves or return to library order. Apply the order and save the volume. Original files keep their library order. If the inventory changes, reopen the contact sheet to review it before exporting. PDF output defaults to the image dimensions. Choose A4, A5, A6, ISO B5, ISO B6, US Letter, Digest (5.5 × 8.5 inches) or Trade (6 × 9 inches), then set orientation and margins. Choose the binding edge and extra gutter for facing sheets. Check a printed sample at actual size. Check the estimated resolution before sending an export to a printer.

## Limits

Imports resume on request. Inventory completeness refers to pages reported by the source. Earlier lost pages or pixels cannot be recovered from the old database alone. Series-scoped block rules replace automatic global matching. Existing global rules are retained separately and inactive.

The preview has no automatic migration, native installer or background daemon. Print presets and layout controls are experimental. Large ZIP supports selected ZIP64 imports. OCR runs one page at a time. Visual comparison searches a chapter on demand. Live source compatibility, power loss during restoration and very large cabinets need further testing. Test copies before replacing a working installation.

## Incremental backup and recovery

Download a full backup and verify the .vitrine file in **Cabinet backup**. After making changes, verify that same full file and select **Download incremental backup**. Keep the original full file and the new .vitrine-delta together. The update records the current state, including deletions. It omits image bytes already in the full file. Each update needs its matching full file only. The backup index is limited to 64 MiB per file, excluding image bytes. Both files contain unencrypted private information.

In a fresh profile, verify the full file, then choose the update under **Verify an incremental backup**. Check **Selected update** against the filename you intended to use, then check the page and hidden image counts. A verified full file on its own restores the older state. Make a new full backup periodically, especially after large imports.

The result receives focus. On a short screen, use Page Down to read a long message before tabbing to **Restore into empty cabinet**. If you see **Backup contains source mismatches**, keep any older copies and read the checksum warning before deciding whether to restore. Cancelling verification or choosing a damaged update removes the restore action. Select a valid pair again.

## Publishing options

Studio crops the original pixel margins before applying quarter turns. Cropped or rotated exports are still images, even for animated originals. Run **Check pages** to review problems before export. Archive metadata omits source addresses by default. Opting in includes web paths for that export. Check names, paths and embedded image metadata before sharing.

**Stream ZIP64** writes directly to a file in browsers with a save picker. Use it for large sets after checking the destination reader. Smaller sets can use the classic ZIP or CBZ download. Use **Large ZIP** for ZIP64 input. The regular Files importer expects a classic archive.

## Editions, PDF books and publishing

Link alternate editions in series details. Each edition keeps its own pages and progress. Review unresolved chapters in saved arcs and Studio assemblies before exporting. Relink them manually when more than one chapter could match.

Choose a local, unencrypted PDF up to 128 MiB and 300 pages. Vitrine renders PNGs at up to twice the page dimensions, 12 megapixels and 6,000 pixels per side. Limits are 32 MiB per render and 256 MiB combined. Annotations and interactive forms are excluded. Check unusual fonts and artwork against your original. **Keep your own PDF.** Use Original PDFs in the backup panel to recover the source. Deleting a rendered page keeps the complete original while another page remains. Removing the last page can remove the attachment. Keep a separate copy.

In **Studio**, use **Front and back** to enter a title page and closing note. Leave either field blank to omit that sheet. Check the image preview for missing characters, choose **Apply text pages**, then **Save volume**. Export history keeps up to 50 entries, can be cleared and is included in backups. Check the downloads folder for requested downloads.

## Search page text

In the reader choose **Search page text**. New PDF imports can supply searchable text automatically. For a verified image without text, choose **Recognize this page** to run the bundled English model locally. Recognition can be cancelled. Search across saved pages and preview highlighted lines or words before jumping. A new image checksum hides old results.

For more than one image, open **Recognize chapter text**. Check the number of pages and language, then choose **Start chapter recognition**. Vitrine works through the current chapter in reading order, one image at a time. **Only pages read in this series through here** limits this operation as well as search. Pages with a saved text layer or no checksum are skipped. If only the current page qualifies, use **Recognize this page**.

Keep search open during recognition. **Cancel recognition** or closing search stops remaining work. Completed pages stay searchable. Start again to process pages still missing text. An image with no recognized words remains eligible. If another tab changes a page, reload and review it before trying again. This operation runs locally. OCR text travels with your cabinet backups.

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

In **Studio**, choose **Check pages** and **Run review**. A print preset also lets you set a resolution threshold. When the summary appears, press Tab to reach **Page findings** if any pages were flagged. Use Page Down to scroll the findings. **Download report** includes all pages, even when only the first 100 flagged rows are shown.

Review counts exclude generated text sheets. Page numbers follow export order, so a front page moves the first artwork to page 2. Inspect the original before acting on a colour, transparency, contrast or possible blank-page warning. For duplex printing, check the first two exported sheets for alternating gutters.

In a linked edition comparison, choose **Find similar pages** to search the second chapter for layouts resembling the first image. Review up to five suggestions. A smaller distance indicates a closer layout. Similar borders and panels can produce incorrect matches. Choose a suggestion to move the comparison without changing reading history. While you compare the same chapter, Vitrine keeps small layout samples for up to 512 pages in memory to speed up repeated searches. Repairing a page or undoing a repair clears the affected suggestions. Closing the comparison discards the index. Nothing is written to your collection.

PDF progress can be cancelled during page preparation. Wait for the current operation to finish. Once the file is handed off to the browser, use the browser download controls.

## Browser compatibility and recovery

Use current desktop Chrome for the preview. Firefox has partial fixture coverage only. **Avoid WebKit for collection work.** Automated retests passed OCR, highlights and original PDF downloads after fixes. Long-term storage and device testing are still incomplete. Do not use a private browsing window for persistent storage. This preview does not migrate your old cabinet automatically.

If **Library unavailable** appears, editing has stopped. Close other Vitrine tabs and follow the warning. If a newer version is required, open that version before continuing. Otherwise check site storage and permissions, then choose **Reload Vitrine**. Keep site data intact.

During folder export, cancelling may leave files already written to the new folder. Inspect it before retrying into a separate folder. A failed or cancelled job does not mark the volume as exported. ZIP64 streaming requires file picker support. Classic ZIP and CBZ still assemble a final download in memory.

If a restore reports that it rolled back after running out of space, keep your backup files. Free space or use an empty browser profile and verify the same files again. For an incremental restore, select the full backup first. Avoid clearing a profile that contains your only copy.

A backup can faithfully preserve a page that was already damaged. Before restoring, check for original checksum warnings, including hidden images and pages inside a spread. Keep older backups if you see a mismatch. Pages without an original checksum can only be checked against the saved archive. Verification and restore keep the dialog open while busy.

Choose **Stop** during a stalled local file read, PDF rendering or text extraction. Stopping a CBZ or PDF import before the database commit cancels both the new shelf and its pages. If a different tab changed the destination, reload and check the series before retrying. A completed commit stays in the library. When you delete the page holding the original PDF, Vitrine checks the receiving page before moving the attachment. If another tab changes that page, reload and review the book before trying again.

Choose **Stop backup** while preparing or verifying a backup to cancel before download or restore. The current file read or checksum may take time to finish. Progress counts file parts, including hidden pages and originals. Wait for the final result before closing the panel. Once the download starts, use your browser’s download controls.

**Cabinet backup → Original PDFs** includes PDFs whose last page is held for review. Save a copy there without releasing the page into the library. Refresh the tab first if another window changed held pages.

## Optional OCR languages

In **Search page text**, open **OCR language** on a page with no text layer. English is bundled. For French or Spanish, select the uncompressed fra.traineddata or spa.traineddata file from tessdata_fast 4.1.0. Wait for the verified language name before starting. The preview validates each selection once and retains the same checked bytes in memory so recognition can finish if the drive disconnects. Other model versions are refused. Choose **Use English** to clear the file, or close search. Only the recognized text and positions are saved with the page. Proofread names and accents against the image. If another tab saves text for the same page first, reload to see that result. Cancellation stops an unfinished save. A completed save remains searchable.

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

The notebook initially shows up to 24 results. **Show more notes and bookmarks** reveals the next group. Markdown export includes the entire filtered result. The subject index opens with up to 24 headings. **Show more subjects** moves the keyboard to the first new heading. **Find a subject** searches all eligible tags, including those that have not appeared yet. Expand a subject to see its references. Closing it hides revealed text previews.

Page turns merge changes already saved by another tab, including bookmarks, exports and reading positions in other chapters. A bookmark alone leaves a newer resume point intact. If storage temporarily refuses a save, keep the tab open and try another edit after freeing space. Unsaved changes in memory cannot survive closing the tab. Avoid simultaneous edits to the same page.

If a progress save fails, the reader warns you above the page controls. After freeing space and turning a page, wait for **Reading progress saved** before reloading. The offline desktop catalog and renderer remain test prototypes.

## If a backup stops because something changed

Vitrine can stop a backup if you move a page out of **Held for review**, change reader settings or edit the import queue while it prepares the file. No partial file is offered. Let edits finish in every Vitrine tab, then try the download again. For an incremental backup, keep the verified full file selected. Verify both files together before relying on the new copy.

## Browser recovery drills and the offline reader

These checks generate disposable data. The first two commands exercise browser workflows. The Electron preview is separate from the browser library.

- Run `VITRINE_BROWSER=chromium npm run test:recovery` for a separate recovery drill. Repeat with `firefox` and `webkit`. The fixtures check restored and repeated queue items, stale tabs, interrupted restoration on startup, repeated profile restarts, repaired originals and stitch history. The regular Chromium suite also interrupts a queued chapter during a storage upgrade and verifies the missing pages after restart.
- Run `VITRINE_BROWSER=chromium VITRINE_VISUAL_PAGES=512 npm run test:reader` for the reader checks. Select `firefox` or `webkit` for the other Playwright engines. The quota case fills only an isolated browser profile. It checks the failure message, frees space and verifies the bookmark and reading position after reload.
- Run `node --test scripts/electron-bundle.test.mjs` on Linux to check that the fixture rejects extra files, linked files and modified code. This test runs without Electron.
- Run `node --experimental-strip-types scripts/native-worker-bundle.mjs` on Linux with Node 22.16 or later. Add an absolute Electron executable path to repeat the worker check in Electron's Node runtime. The drill stages two synthetic pages, rejects an incomplete bundle, moves the read-only command and worker files to a Unicode path with spaces, then resumes copying. After the worker exits it disconnects the source and checks the saved bytes in reading order.
- With an existing Linux Electron executable, run `node scripts/electron-reader.mjs /absolute/path/to/electron`. The launcher builds a read-only app directory containing only `main.cjs`, `preload.cjs`, `index.html` and `reader.js`. Profiles, test images, catalogs and recovery files stay in a separate temporary directory. The launcher checks the four files and their SHA-256 hashes after each launch.
  - The first process copies synthetic pages, records a linked page and removes its source. It checks offline reading, interrupted work, damage and retry.
  - Two fresh profiles then verify a moved snapshot without the original catalog, save a bookmark and resume at the expected chapter and pixel. The launcher removes both temporary directories on exit.
- To exercise the catalog and queue under the same Electron runtime, run `ELECTRON_RUN_AS_NODE=1 /absolute/path/to/electron --experimental-strip-types --test --test-concurrency=1 src/desktop/*.test.ts`.

### Offline preview controls

Use Page Up and Page Down to turn pages, [ and ] to change chapters, or enter a page number and choose Go. Horizontal arrows follow the reading direction. Escape closes the preview.

- **Source required** appears when you jump directly to a linked page. Ordinary page turns skip these pages and report how many were skipped. The offline preview reads managed copies only. To check a linked image, reconnect the original drive and open the native catalog with its original input folder.
- **Page unavailable** means the preview could not read a managed copy. Check that copy, then choose **Retry page** to try the same position again.

The Electron check runs offscreen on Linux. It does not install a desktop app, test a Windows drive, or settle the choice of native shell.

Press **?** to open keyboard help. Escape returns to reading. For a tall page, choose **Fit width** and use Shift with Up or Down to pan. **Fit page** shows the whole page again. The next page starts at the top. Changing the fit keeps the original pixels.

The experimental Electron host saves the last successfully displayed managed page in a local marker beside the catalog. Adding earlier pages keeps the same destination. If the catalog or page was replaced, or the marker cannot be read, the preview warns you and allows reading from the beginning without updating the marker. Damaged copies and disconnected references do not advance progress. The marker is specific to this catalog and is outside browser backups. The fixture exercises these paths with synthetic inputs.

The first save creates an empty `.vitrine-resume-v1.lock` file beside the marker. Leave it in place. Two cooperating hosts use it to prevent a late save from overwriting another window’s progress. If the preview reports a save problem, close the other window and reopen the book to check the position. A partial page turn cannot advance the bookmark.

## Try a native folder import

Use Node 22.16 in a development checkout. Work on a **private copy of one series**. Start with a scratch directory containing a folder called `Scans` and an empty folder called `Backups`. Choose a new catalog name, here `Trial`. These commands use relative paths from the repository root.

```sh
node --experimental-strip-types scripts/native-import.mjs stage Scans Trial
node --experimental-strip-types scripts/native-import.mjs resume Scans Trial
node --experimental-strip-types scripts/native-import.mjs check Trial
node --experimental-strip-types scripts/native-import.mjs snapshot Trial Backups
node --experimental-strip-types scripts/native-import.mjs transfer Trial Trial.vitrine "Sample series"
```

1. **Stage** records the paths and hashes of up to 4,096 images. Hidden entries, links and other files are skipped. Review the selected and ignored counts. If input validation fails before the queue is saved, keep any partial folder separate and start again with an unused catalog name.
2. **Resume** runs the copy worker. Keep both folders connected. If the catalog or its object folder changes during a copy, reconnect the original and run **Check** before retrying. Ctrl+C requests a stop. When the original catalog remains readable, Resume prints an `interrupted` summary and exits with status 130. Check `pendingJobs` and `pendingPages` before resuming. These totals include jobs the worker could not reach after a storage error. If the command stops without a summary, use **Check** before resuming. The older `pending` field counts jobs on Resume and pages on Check. If files changed, recover the exact original files or start a new trial. Repeating a completed request saves zero pages.
3. **Check** reports unique managed images, integrity failures, pending page count and linked pages. Check for `managedIntact: true` and zero pending pages before disconnecting the input. Check again after disconnecting. A managed checksum cannot establish that the original image is visually correct.
4. **Snapshot** creates and independently verifies a new directory. Keep the returned folder name and `catalogDigest` in a private record separate from the backup. Use a filesystem that supports hard links.
5. **Transfer** exports the current series to a new file. This step uses the browser transfer limits, including 256 MiB of images. Verify the file under **Cabinet backup** in an empty disposable profile. The transfer includes private relative paths in page notes. Keep the native snapshot for earlier revisions and pending work.

Finish pending copies before you transfer. The command checks the queue when it starts and exports the committed pages it lists. A chapter saved after that list is read appears in the next transfer. To include it, run **Check** and transfer again with a new filename.

For a reading trial with portable progress, first resume interrupted jobs on a separate working copy of the verified snapshot. Make a fresh snapshot with no pending jobs before setting up the trial. Running a copy job inside the trial would change the catalog covered by its receipt.

To include the last confirmed page from a managed reading trial, use the separate command below. For the Linux trial below, close the reader and supply the recovered subdirectory of ReaderTrial. Use managed images only. The ordinary transfer omits progress.

```
node --experimental-strip-types scripts/native-import.mjs transfer-position ReaderTrial/recovered Trial-with-position.vitrine "Sample series"
```

Open the file in this build of Vitrine. Restore into an empty disposable profile and use **Resume**. Only that page counts as seen. The transfer preserves any existing reading list, bookmarks and display preferences. A missing or outdated position stops the command. Confirm the page in the trial first or use an ordinary transfer. Older preview builds may ignore the position. Keep the native copy until you have checked the page and chapter.

For the synthetic handoff test, run `VITRINE_BROWSER=chromium node --experimental-strip-types scripts/book-browser.mjs --native-position`. It checks the selected pixel after transfer and the reading position after another profile restores a full and incremental pair.

The commands run locally and stop when the requested operation finishes. They do not install a service or prompt for drive access. Use only test copies here. Keep paths and titles out of shared terminal logs and shell history.

### Index a folder in place

Use `node --experimental-strip-types scripts/native-import.mjs reference Scans Links` with a **new** catalog called `Links`. The originals stay in the input tree. Run `node --experimental-strip-types scripts/native-import.mjs check-source Scans Links` to compare linked images. If the source is unavailable or an image has changed, keep the original catalog for comparison. A snapshot records references without their image bytes. A browser transfer requires managed copies.

### Watch one folder

Choose one command after the initial import has finished. Leave the terminal open. Ctrl+C stops the watch. Neither command installs a background service.

```sh
node --experimental-strip-types scripts/native-import.mjs watch-copy Scans Trial
node --experimental-strip-types scripts/native-import.mjs watch-reference Scans Links
```

If a copy request is waiting at startup or arrives during a scan, the watcher stops with a `blocked` report showing `pendingJobs` and `pendingPages`. Resume the copies before restarting the watch.

The ordinary watcher checks the top level on startup and after local file events settle. Subfolders are included only during the initial import. Watch up to 4,096 supported images. The report counts saved revisions, missing names and failed images. Removing an input file leaves the earlier record intact. A reference watch keeps existing managed copies of unchanged images. A changed input becomes a new revision in the selected mode. If a drive disconnects, reconnect it and restart the command. Stop the watch before making a separate snapshot or transfer.

For nested chapter folders, opt in with `watch-tree-copy Scans Trial` or `watch-tree-reference Scans Links` in the same command. Start with a staged, fully resumed catalog or an initialized reference catalog. Use a dedicated input folder. All visible subfolders are in scope, including chapters added later. File events trigger a new scan after a quiet period. Restart after an outage to reconcile changes that the operating system missed.

A tree scan covers up to 256 directories including the root, 16,384 entries and 4,096 supported images. Hidden names and symbolic links are skipped. Resolve conflicting filenames and retry after any limit error. A moved file can appear as one missing name and one new name. The catalog retains saved revisions. Missing linked bytes still need the original source.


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

Before opening the copy, keep the `catalogDigest` returned by `snapshot(parent)` somewhere separate. It identifies the exact catalog and its list of original image hashes. Move the whole folder together. With the source disconnected and all writers closed, run this command in the development checkout, supplying the folder and the saved digest.

```sh
node --experimental-strip-types scripts/verify-snapshot.mjs "path/to/snapshot" "saved-64-character-digest"
```

Check for `"verified":true` and a zero exit status. The tool checks the closed catalog and each unique managed image, including earlier revisions. It prints counts only. `references` counts linked revisions and `queued` counts queued pages. Neither count means those external bytes were copied. A digest kept beside a modified catalog cannot prove who made it.

If the check fails, retain both copies. An opened catalog may have SQLite recovery files. Leave them intact. Retry on a fresh detached snapshot with its own saved digest. This check never opens the source drive, repairs images or runs pending jobs.

A newly created snapshot contains a standalone catalog. Verification can run on a read-only volume. The verifier rejects catalog paths or job keys over 128 KiB in SQLite storage, embedded null characters and invalid prior revisions. If verification fails, keep the source and the entire snapshot intact. Do not delete SQLite side files to make a check pass.

**Which pages can I read offline?** The reader uses the latest revision of each path. A managed copy followed by a reference still requires the source, even if both revisions have identical bytes. Reversing that order gives the same counts, but the reader now opens the managed copy. Check the page itself before retiring the original. To keep a referenced page offline, reconnect the original source, explicitly import it as a copy in the working catalog and reopen the reader.

Run `node --experimental-strip-types --test src/desktop/snapshot-counts.test.ts` to try both orders with synthetic pages. Each case includes one queued job with two pages.

### Practice a recovery across two filesystems

Run `node --experimental-strip-types scripts/native-recovery.mjs FIRST SECOND` with two existing scratch folders on different filesystems that support hard links. The drill creates its own temporary subdirectories and synthetic pages. It removes the simulated original, rejects an incomplete transfer, checks the intact working copy before opening it, then reconnects the input and finishes the queued job. It verifies the separate backup again and removes the temporary folders.

Keep an untouched, verified snapshot on another drive. Copy its entire directory to a fresh working folder and verify that folder against the same saved digest before opening it. An ordinary SQLite open can create files beside the catalog. If the copy fails verification, use a different empty working folder and keep the backup intact.

## Repeat storage checks

To test an isolated Playwright profile across 25 launches, run `VITRINE_BROWSER=webkit node scripts/restore-browser.mjs --cycles=24`. The first 12 edits add tags to 24 sample pages. The next 12 change individual notes. Every restart checks the original images and the edits, then verifies a full and incremental backup together. For a separate repair test use `--repair-cycles=12`. Both commands use temporary profiles and remove them afterward.

## Check that a restored copy is independent

In a development checkout with Node 22.16 and Playwright Chromium installed, run `VITRINE_BROWSER=chromium node --experimental-strip-types scripts/restore-browser.mjs --profile=96`. Use a smaller count such as 4 for a quick check. The test creates temporary files and separate browser profiles. It removes its own backup files after verification and before restoring, then restarts the browser and compares each saved page and the selected theme. It never needs your collection. The incremental case replaces the first page and changes the theme.

The Linux Chromium result includes sampled browser process memory in KiB. The Firefox and WebKit runs check the same images without reporting process memory. This fixture covers loss of access after verification. Keep your own backup media connected during verification and keep your original files until you have checked the restored copy.

## Try an older build on a disposable collection

Close other Vitrine tabs before changing versions. An older tab can keep a database upgrade waiting. A newer database version can prevent older builds from opening it even if the extra store has been removed. Keep the original profile intact and keep a verified backup from before the upgrade. If you need to go back, use a separate empty profile and a copy of the backup. Verify originals, notes and reading position before deciding which copy to keep. A backup made before the upgrade cannot contain later edits.

### Developer recovery checks

Use a trusted source checkout of [c2be466](https://github.com/CFhacky/vitrine/tree/c2be4666a836e017063022fc1baecd5da998da0a) in a separate directory. The commands below use Node 22.16, the current dependencies and synthetic data. Replace the example path with the checkout directory. Never supply a browser profile, catalog or collection.

```sh
VITRINE_BROWSER=chromium node scripts/profile-rollback.mjs "../vitrine-c2be466"
node --experimental-strip-types scripts/native-rollback.mjs "../vitrine-c2be466"
```

The browser check creates a version 1 profile and explicitly upgrades its copy. The earlier writer must refuse this upgraded library. The fixture uses the previous decoder by default. Add `--restore-with-current` to decode the compatible archive with this build. Both paths use the earlier writer in an empty profile and verify a legacy edit followed by a second explicit upgrade. Neither path downgrades the existing database.

The desktop check verifies two historical source files before loading them. It creates a v1 SQLite catalog, saves a detached snapshot and tests a source mismatch before migration. The older build refuses the upgraded v2 catalog. It can reopen a working copy of the v1 snapshot, which the current build can then upgrade independently. Keep the preserved copy closed and reconnect the original source for linked files. Run older clients only on disposable copies. The ccd9778 client changed the catalog digest before refusing v2.

## Read a detached snapshot in Electron

Use a trusted, closed test snapshot, Node 22.16 and an existing Electron installation. Replace the executable, folder and saved digest below.

```sh
node --experimental-strip-types scripts/electron-reader.mjs /absolute/path/to/electron --preview "Backups/vitrine-snapshot-EXAMPLE" SAVED_DIGEST
```

The launcher verifies the snapshot, copies the catalog and managed images to a private temporary folder, then verifies the copy. Allow temporary space for the full managed collection. Reading starts at the first current managed page. Linked pages need the original drive. **The session’s reading position is temporary.** Close preview removes the working copy on a normal exit. A host crash may leave a private temporary folder.

On Linux, `--preview` prints a random temporary staging ID before copying. If the launcher dies during that copy, run `node scripts/reader-stage.mjs vitrine-electron-XXXXXX` with the exact ID and the same temporary directory. This read-only check reports the number and size of staged image files. It inspects only that folder, stops after 65,536 images and refuses unfamiliar layouts or a visible owner process. It cannot assess a session that already started the reader. A missing process alone does not prove a copy is abandoned. Keep the original backup. Only remove a temporary copy you independently recognize after all associated processes have closed. Leave uncertain folders intact.

For an automated Linux check, substitute `--check-snapshot`. It opens offscreen, checks the first available page reached the canvas and closes. For generated input use `node --experimental-strip-types scripts/reader-session-check.mjs /absolute/path/to/electron`. Windows and the visible window still need hands-on testing.


### Publishing camera scans

PDF export follows JPEG camera orientation, including mirrored scans, when fitting a page to paper. For direct JPEG embedding it removes EXIF and XMP (APP1), Photoshop (APP13) and comment segments, including between progressive scans, and discards trailing bytes after the JPEG end marker. The compressed picture stays intact. The original in the cabinet stays unchanged. This is not complete anonymization. Inspect titles, bookmarks, visible content and other embedded information before sharing. Original-file exports and backups can retain camera metadata.

To reproduce the placement check run `python scripts/jpeg-publication.py` with Pillow and PyMuPDF installed and Node 22.16 on PATH. To exercise detached recovery, set `VITRINE_TEST_VOLUME` to a writable scratch folder on another filesystem than the OS temporary folder. Run `node --experimental-strip-types --test src/desktop/cross-volume.test.ts`. Use disposable storage. A failed catalog identity check requires reopening the intended library before making a fresh snapshot.

### Migration checks

To test migration, run `node scripts/profile-roundtrip.mjs ../older` and `node --experimental-strip-types scripts/backup-compatibility.mjs ../older`. Use a trusted version 1 source checkout with dependencies and scripts/restore-fixture.ts, such as 453f662. Never supply a browser profile. Run `node scripts/revision-upgrade.mjs` for interruption tests. The React keyboard fixture runs with `node scripts/audit-browser.mjs --storage-gate --blocked-upgrade`.

### Keep a position in a separate Linux trial

Choose a trusted, closed test snapshot and a new folder outside the backup and any live catalog. Keep trial copies, transfers and new backups in separate sibling folders. Writing inside an existing snapshot can invalidate its receipt. If an unexpected file appears during copying, keep that partial copy separate and retry in a clean folder. Allow space for a full copy. Create it once, then use the second command on each launch.

```sh
node --experimental-strip-types scripts/reader-trial.mjs "Backups/vitrine-snapshot-EXAMPLE" SAVED_DIGEST "ReaderTrial"
node --experimental-strip-types scripts/electron-reader.mjs /absolute/path/to/electron --trial "ReaderTrial"
```

Each launch verifies the trial’s catalog and managed images. The reader opens the catalog read-only and keeps a progress marker and lock beside it. The Electron profile stays temporary. The launcher accepts only the initialized working folder. A copied folder or a newly mounted filesystem may fail the identity check. Keep the original backup and its digest. If setup stops, preserve the partial folder and retry with a fresh destination. Do not edit the receipts.

For a disposable two-launch check, run `node --experimental-strip-types scripts/reader-trial-check.mjs /absolute/path/to/electron`. It generates three images, disconnects the source and verifies that the next launch paints the saved page after a linked gap.


## Check the first browser database

Run `VITRINE_BROWSER=chromium node scripts/historical-profile.mjs` in a checkout containing the history of commit `307861a`. You can also pass a separate source checkout of that revision as the final argument. The script checks four original source files against their recorded digests and uses disposable profiles. Never supply a browser profile or a collection directory.

The current reader displays the first two pages in sequence while keeping their stored order values of 40 and 41. The original client rewrites those values to 0 and 1 on startup. It runs only on a closed copy of the synthetic restore. On Linux WebKit, that old client lost immediate access to the image data after rewriting. The current reader recovered both copies on reopening. Preserve the original profile before trying another version. Use a verified backup and an empty profile for recovery.

## Test a native catalog upgrade

Run `node --experimental-strip-types scripts/historical-catalog.mjs` in a full checkout with the original native revisions `ccd9778` and `4cb5be1`. The drill uses temporary directories, pinned source files and generated images. It checks two historical revisions of an image, a linked page, source changes and queued work.

Keep the verified snapshot separate. The first native version can change SQLite's journal mode before it refuses to open a newer catalog. Even this failed attempt changes the catalog digest. Open only a disposable working copy with an older client. If that copy changes, return to an untouched snapshot and verify it with the digest saved at creation.

## Save long chapters and interrupt an export

Studio numbers all images in a chapter to the same width. For example, a 1,001-page chapter starts with 0001.png if the first image is a PNG. Readers sorting names alphabetically should now show page 101 after 100. Existing published archives are unchanged. Export a fresh copy to update the names.

Stop backup cancels a pending original read. Cancelling a folder export can leave completed files and empty folders behind. Let the destination finish cleanup and retry in a new folder. Verify the result before removing originals. Incremental verification refuses a mismatched full backup before scanning the image payload. A matching full backup still gets a complete check.

For a synthetic developer check, use Node 22.16, Playwright Chromium and Python 3.10+ with Pillow available as `python`. Run `VITRINE_BROWSER=chromium node scripts/library-browser.mjs --long-chapter` from a POSIX shell. This checks order, image data, manifest and default address omission in a disposable 1,001-page volume.

In the folder preview you can enter a numbered chapter as 第１２話, 第12章, 第12话, 제 12화 or الفصل ١٢. These labels identify the same chapter as Chapter 12. Automatic folder discovery keeps its existing rules. If Studio is still rendering when you cancel, the encoder may finish in the background. Its output is discarded. Files already written can remain on disk.

## Test a transfer after the reader window closes

On Linux, run `node scripts/electron-background.mjs /absolute/path/to/electron` from the checkout with a local Electron executable. This test uses two generated images and a temporary catalog. It interrupts the transfer before publication, starts a fresh worker and closes the window. When the window reopens, it announces completion only if both the transfer and a separate offline check succeeded. A missing image or interrupted job must never produce that message.

This test does not install a background service, send system notifications or certify recovery after power loss. Continue to keep the command window open for normal preview transfers.

## Check a large illustrated restore

Run `VITRINE_BROWSER=chromium node --experimental-strip-types scripts/restore-browser.mjs --profile=1024 --illustrated` with Node 22.16 after npm ci. Use 3 to 1,024 synthetic pages. The test reopens disposable profiles after full and incremental restores, verifies each image hash and reads each page number from decoded pixels. For a larger byte load use the separate uncompressed stripe test without --illustrated and up to 255 pages.

In edition comparison, **Find similar pages** reports how many available images it checked. Missing, unreadable and low-detail pages are counted separately from suggestions. **Cancel search** also works while reusing a previous comparison. In the library, press Escape in reading history to return to its button.

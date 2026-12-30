import { PdfOriginals } from "./pdf-originals";
import { captureWithPreferences } from "@/lib/backup-snapshot";
import { restoreCabinetCopy, withImportAccess } from "@/lib/restore-recovery";
import { backupKeys as keys, validateBackupPreferences } from "@/lib/backup-preferences";
import { pageDigest } from "@/lib/page-digest";
import { stageExport as waitForCheck } from "@/lib/export-stage";
import { auditCabinet, type AuditFinding } from "@/lib/cabinet-audit";
import { readProgress } from "@/lib/progress";
import * as Dialog from "@radix-ui/react-dialog";
import { useLayoutEffect, useRef, useState } from "react";
import { Database } from "lucide-react";
import { Button } from "./button";
import { useCabinet, readRawCabinet, replaceDamagedImage, ReplacementReadError, undoImageReplacement, type Piece, type PieceInput } from "@/lib/cabinet-store";
import { readImportArchive, type HeldPage } from "@/lib/import-journal";
import { encodeBackup, inspectBackup, type BackupOptions } from "@/lib/backup";
import { formatBytes } from "@/lib/format";

type VerifiedCopy = Awaited<ReturnType<typeof inspectBackup>> & { update?: string };
type ReviewIssue = AuditFinding & { replacement?: { page:Piece; hash:string } };
// Keep the result or action in view when the dialog reflows. The first
// line of a long warning must remain readable even on a short screen.
function revealBackupFocus(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return;
  if (target.matches('[role="status"]')) target.scrollIntoView({ block: "start" });
  else if (target.matches(":is(button,input,summary):focus-visible"))
    target.scrollIntoView({ block: "nearest" });
}

function watchBackupDialog(dialog: HTMLDivElement | null) {
  if (!dialog) return;
  const observer = new ResizeObserver(() => {
    const active = document.activeElement;
    if (dialog.contains(active)) revealBackupFocus(active);
  });
  observer.observe(dialog);
  return () => observer.disconnect();
}

export function BackupPanel({disabled=false, held, onRepair}: {
 held: Record<string, HeldPage[]>;
 disabled?: boolean;
 onRepair?: (url: string) => void;
}) {
 const cabinet = useCabinet();
 const [full,setFull] = useState<File|null>(null);
 const [verified, setVerified] = useState<VerifiedCopy | null>(null);
 const copy = verified?.data;
 const integrity = verified?.integrity;
 const warning = integrity && (integrity.mismatched > 0 || integrity.unverified > 0);
 const restoreDescription = [
   verified?.update && "backup-update", warning && "backup-integrity",
 ].filter(Boolean).join(" ");
 const [message,setMessage] = useState("");
 const [retryPage,setRetryPage] = useState<string | null>(null);
 const [busy,setBusy] = useState(false);
 const [storage,setStorage] = useState("");
 const status = useRef<HTMLParagraphElement>(null);
 const showResult = useRef(false);
 useLayoutEffect(() => {
   if (busy || !showResult.current) return;
   showResult.current = false;
   status.current?.focus({ preventScroll: true });
   revealBackupFocus(status.current);
 }, [busy, message]);
 async function run(task:()=>Promise<void>){
   showResult.current = true;
   setRetryPage(null);
   setBusy(true); setMessage("Checking cabinet…");
   try {await task()} catch(e){setMessage(e instanceof Error ? e.message : "Backup operation failed.")}
   finally {setBusy(false)}
 }
 const [operation,setOperation] = useState<AbortController|null>(null);
 async function runBackup(task:(options:BackupOptions)=>Promise<void>){
   const controller = new AbortController();
   const {signal} = controller;
   setOperation(controller);
   await run(async ()=>{
     try {
       let previous = -1;
       await task({
         signal,
         onProgress: ({phase,completed,total})=>{
           if(signal.aborted) return;
           const percent = total ? Math.floor(100*completed/total) : 0;
           if(completed && percent===previous && completed!==total) return;
           previous=percent;
           const action = phase==="base" ? "Checking full backup" :
             phase==="encode" ? "Preparing backup" : "Verifying backup";
           setMessage(action+" · "+completed+" of "+total+" file parts");
         }
       });
     } catch(error) {
       if(!signal.aborted) throw error;
       setMessage("Backup cancelled.");
     } finally {
       setOperation(null);
     }
   });
 }
 const [issues,setIssues]=useState<ReviewIssue[]>([]);
 const [replacement,setReplacement] = useState<{page: Piece; hash:string; file:File} | null>(null);
 const [verification,setVerification] = useState<AbortController | null>(null);
 const edited = cabinet.pieces.filter(p => p.imageHistory?.length);
 async function verify(){
   const controller = new AbortController();
   setVerification(controller);
   try {
     await checkImages(controller.signal);
   } catch (error) {
     if (!controller.signal.aborted) throw error;
     setMessage("Verification cancelled. No data changed.");
   } finally {
     setVerification(null);
   }
 }
 async function checkImages(signal: AbortSignal){
   setIssues([]);
   setReplacement(null);
   const [{jobs,quarantine},raw] = await waitForCheck(
     Promise.all([readImportArchive(), readRawCabinet()]), signal,
   );
   const findings:ReviewIssue[]=[...raw.issues, ...auditCabinet({
     pages:raw.pages, shelves:raw.shelves, jobs, held:quarantine, bookmarks:readProgress().bookmarks
   })];
   let legacy=0;
   const inputs: PieceInput[] = [...raw.pages, ...quarantine.map(q=>q.input)];
   const visited = new Set<PieceInput>();
   for (let index=0; index<inputs.length; index++){
     signal.throwIfAborted();
     const piece=inputs[index];
     if(visited.has(piece)) continue;
     visited.add(piece);
     if(index%10===0) setMessage("Checking image "+(index+1)+" of "+inputs.length);
     if(piece.originals) inputs.push(...piece.originals);
     const where=(raw.shelves.find(s=>s.id===piece.shelfId)?.name ?? "Unknown shelf")+" / "+piece.title;
     if(!(piece.blob instanceof Blob)){
       findings.push({severity:"error", detail:"Missing image: "+where});
       continue;
     }
     if(piece.pdfSource) {
       try {
         if(await waitForCheck(pageDigest(piece.pdfSource.blob), signal)!==piece.pdfSource.digest)
           findings.push({severity:"error",detail:"Original PDF checksum mismatch: "+where});
       } catch { findings.push({severity:"error",detail:"Unreadable original PDF: "+where}); }
     }
     signal.throwIfAborted();
     const active = raw.pages[index];
     const damage: string[]=[];
     let hash:string | undefined;
     if(!piece.sourceDigest) legacy++;
     if(!piece.blob.size) damage.push("Missing image");
     else {
       if(piece.sourceDigest) {
         try {
           hash=await waitForCheck(pageDigest(piece.blob), signal);
           if(hash!==piece.sourceDigest) damage.push("Checksum mismatch");
         } catch { findings.push({severity:"warning",detail:"Could not check digest: "+where}); }
       }
       signal.throwIfAborted();
       try {
         // A native decode may finish after Stop. Dispose of the bitmap
         // even when a new verification is already running.
         await waitForCheck(createImageBitmap(piece.blob).then(image => image.close()), signal);
       } catch { damage.push("Unreadable image"); }
     }
     signal.throwIfAborted();
     if(damage.length){
       // Offer replacement only for a current stored row, never its embedded
       // originals or a held page with a matching image address.
       if(active && !hash) {
         try {
           hash=await waitForCheck(pageDigest(active.blob), signal);
         } catch {
           signal.throwIfAborted();
         }
       }
       findings.push({
         severity:"error", detail:damage.join(" · ")+": "+where,
         replacement: active && hash ? {page:active,hash} : undefined,
       });
     }
   }
   signal.throwIfAborted();
   setIssues(findings);
   setMessage("Checked "+raw.pages.length+" pages and "+(inputs.length-raw.pages.length)+
     " held or original images. "+findings.length+" findings. "+legacy+" without an original checksum.");
 }
 async function applyReplacement(){
   if(!replacement) return;
   try {
     await replaceDamagedImage(replacement.page,replacement.hash,replacement.file);
   } catch (error) {
     if (error instanceof ReplacementReadError) {
       setRetryPage(replacement.page.id);
       setReplacement(null);
     }
     throw error;
   }
   setReplacement(null);
   setIssues([]);
   setMessage("Replaced "+replacement.page.title+". Open Image replacements to undo. Verify again to refresh findings.");
 }
 async function rollback(page:Piece) {
   await undoImageReplacement(page);
   setReplacement(null);
   setIssues([]);
   setMessage("Restored previous bytes for "+page.title+". Verify again to inspect them.");
 }
 async function verifyFile(file: File, base?: File) {
   setVerified(null);
   if (!base) setFull(null);
   await runBackup(async (options) => {
     const { data, integrity } = await inspectBackup(file, base, options).catch(error => {
       if (error instanceof DOMException && ["NotFoundError", "NotReadableError"].includes(error.name)) {
         throw Error("A backup file could not be read. Select the full backup again, then any matching incremental file.", { cause: error });
       }
       throw error;
     });
     options.signal?.throwIfAborted();
     validateBackupPreferences(data.preferences);
     if (!base) setFull(file);
     setVerified({ data, integrity, update: base ? file.name : undefined });
     const pages = data.pages.length;
     const hidden = data.journal.quarantine.length;
     const counts = pages + (pages === 1 ? " page" : " pages") + " and " +
       hidden + (hidden === 1 ? " hidden image" : " hidden images");
     setMessage((integrity.mismatched ? "Backup contains source mismatches. " :
       base ? "Verified incremental backup. " : "Verified ") + counts +
       (integrity.unverified && !integrity.mismatched && !base ? " against the backup. " : ". ") +
       (cabinet.pieces.length ? "Restore in a fresh browser profile." : "Restore applies the preferences saved in this backup."));
   });
 }
 async function backup(options:BackupOptions,base?: File){
   const capture = () => captureWithPreferences(readRawCabinet, {
     keys, storage: localStorage, signal: options.signal,
   });
   // Keep restore and clear out of the capture window. Hashing never
   // holds the lock. Read-only backups also work without Web Locks.
   const { library: raw, journal, preferences } =
     await (navigator.locks ? withImportAccess(capture) : capture());
   const shelfIds=new Set(raw.shelves.map(s=>s.id));
   if(raw.issues.some(i=>i.severity==="error") ||
     raw.pages.some(p=>!p.blob.size || !shelfIds.has(p.shelfId))) {
     throw Error("Backup stopped to avoid omitting stored records. Verify the cabinet and resolve malformed rows, empty images or missing shelves first.");
   }
   const pages = raw.pages.map(p=>({...p,tags:p.tags??[],order:p.order??0}));
   const data = { pages, shelves: raw.shelves, journal, preferences };
   validateBackupPreferences(preferences);
   const file = await encodeBackup(data,base,options);
   options.signal?.throwIfAborted();
   const link=document.createElement("a");
   link.href=URL.createObjectURL(file);
   link.download="Vitrine-"+new Date().toISOString().slice(0,10)+(base ? ".vitrine-delta" : ".vitrine");
   link.click(); setTimeout(()=> URL.revokeObjectURL(link.href),60000);
   setMessage(base ? "Incremental download requested (" + formatBytes(file.size) + "). Keep " + base.name +
     " with it. Select the new file below to verify the pair." : "Download requested. Choose the downloaded file below to verify it.");
 }
 async function restore(){
   if(!copy) return;
   status.current?.focus();
   const [before, raw]=await Promise.all([readImportArchive(),readRawCabinet()]);
   if(cabinet.pieces.length || raw.pages.length || raw.issues.length || raw.shelves.length!==1 || before.jobs.length || before.quarantine.length) throw Error("Restore requires an empty cabinet. Open a fresh browser profile.");
   const prefKeys=[...keys,...copy.shelves.map(s=>"vitrine-reader:"+s.id)];
   setMessage("Restoring cabinet…");
   await restoreCabinetCopy(copy,prefKeys);
   location.reload();
 }
 // Put read failures immediately before the affected input. Tab returns
 // to that picker even when verification found several damaged pages.
 const result = <p ref={status} tabIndex={-1} role="status" className="text-base">{message}</p>;
 return <Dialog.Root onOpenChange={open=>{
   if(!open){verification?.abort();setRetryPage(null);setReplacement(null);setVerified(null);setFull(null);setIssues([]);setMessage("");return}
   navigator.storage?.estimate?.().then(({usage,quota})=>{
     if(quota) setStorage(formatBytes(usage??0)+" used of "+formatBytes(quota)+" browser allowance");
   }).catch(()=>{});
 }}>
 <Dialog.Trigger aria-label="Cabinet backup" title="Cabinet backup" disabled={disabled||!cabinet.ready||!!cabinet.error}><Database size={19}/></Dialog.Trigger>
 <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/60"/>
 <Dialog.Content
   ref={watchBackupDialog}
   onFocusCapture={({ target }) => revealBackupFocus(target)}
   onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
   onPointerDownOutside={event => { if (busy) event.preventDefault(); }}
   className="fixed inset-x-[min(1rem,16px)] top-1/2 z-50 mx-auto max-h-[90dvh] max-w-md -translate-y-1/2 overflow-auto scroll-py-1 rounded-lg bg-surface text-base text-fg p-[min(1.5rem,24px)] flex flex-col gap-4 wrap-anywhere [&_button]:h-auto [&_button]:min-h-11 [&_button]:shrink-0 [&_button]:py-2">
 <Dialog.Title className="font-display text-2xl">Cabinet backup</Dialog.Title>
 <Dialog.Description>Keep a private copy of stored images, reading progress, covers, import records and hidden pages. This file includes source addresses and is unencrypted.</Dialog.Description>
 <p className="text-sm">{cabinet.pieces.length} pages · {storage}</p>
 <Button disabled={busy} onClick={()=>void run(verify)}>Verify cabinet</Button>
 {verification && <Button tone="quiet" autoFocus onClick={()=>verification.abort()}>Stop verification</Button>}
 {issues.length>0 && <ol className="text-sm space-y-2">
  {issues.map(({severity,detail,repairUrl,replacement:target},index)=>(
    <li key={index} className="break-words">
      <span id={"finding-" + index}><b>{severity}</b> {detail}</span>
      {target && retryPage===target.page.id && result}
      {target && <label className="block mt-2">Choose a local replacement
        <input type="file" id={"replacement-" + index} aria-describedby={"finding-" + index}
          disabled={busy || disabled} accept="image/jpeg,image/png,image/gif,image/webp,image/bmp,image/avif"
          className="block max-w-full p-2 border border-line" onChange={e=>{
            const file=e.target.files?.[0];
            if(file) {
              if(retryPage) {setRetryPage(null);setMessage("");}
              setReplacement({...target,file});
            }
            e.target.value="";
          }}/>
      </label>}
      {target && replacement?.page.id===target.page.id && <div className="my-2">
        <p id={"confirm-" + index}>Replace {target.page.title} with {replacement.file.name} ({formatBytes(replacement.file.size)})? The original stays available for undo.</p>
        <div className="flex flex-wrap gap-2 mt-2">
          <Button aria-describedby={"confirm-" + index} disabled={busy || disabled} onClick={()=>void run(applyReplacement)}>Replace image</Button>
          <Button tone="quiet" disabled={busy} onClick={()=>{
            setReplacement(null);
            document.getElementById("replacement-" + index)?.focus();
          }}>Cancel</Button>
        </div>
      </div>}
      {repairUrl && onRepair && (
        <div className="mt-1">
          <Dialog.Close asChild>
            <Button tone="quiet" aria-describedby={"finding-" + index} disabled={busy || disabled} onClick={()=>onRepair(repairUrl)}>
              Repair missing pages
            </Button>
          </Dialog.Close>
        </div>
      )}
    </li>
  ))}
 </ol>}
 {edited.length>0 && <details>
   <summary className="cursor-pointer">Image replacements ({edited.length})</summary>
   <ol className="text-sm space-y-2 mt-2">
     {edited.map((page,index)=><li key={page.id} className="break-words">
       <p id={"edited-page-" + index}>{cabinet.shelves.find(s=>s.id===page.shelfId)?.name} / {page.title}</p>
       <Button aria-describedby={"edited-page-" + index} disabled={busy || disabled} tone="quiet" onClick={()=>{
         if(window.confirm("Restore the previous image for " + page.title + "? It may be damaged. This removes the current replacement.")) void run(()=>rollback(page));
       }}>Undo replacement</Button>
     </li>)}
   </ol>
 </details>}
 <PdfOriginals pages={cabinet.pieces} held={held}/>
 <Button disabled={busy} onClick={()=>void runBackup(backup)}>Download backup</Button>
 <label>Verify a trusted backup
 <input type="file" className="block max-w-full p-2 border border-line" accept=".vitrine" onChange={e=>{
 const file=e.target.files?.[0];if(!file)return;
 e.target.value="";
 void verifyFile(file);
 }} disabled={busy}/></label>
 {full && <section className="flex flex-col gap-3 text-sm border-t border-line pt-3">
   <h3 className="font-semibold">Incremental backups</h3>
   <p className="break-words">Full backup · {full.name}</p>
   <p>Keep both files. Each update includes all current records and only the image data missing from this full backup. To restore, verify this full backup first, then select one update.</p>
   {cabinet.pieces.length > 0 && <Button tone="quiet" disabled={busy} onClick={() => void runBackup(options => backup(options,full))}>Download incremental backup</Button>}
   <label>Verify an incremental backup
     <input type="file" className="block max-w-full p-2 border border-line" accept=".vitrine-delta" disabled={busy} onChange={e=>{
       const file=e.target.files?.[0];
       e.target.value="";
       if(file) void verifyFile(file,full);
     }}/>
   </label>
   {verified?.update && <p id="backup-update" className="break-words">Selected update · {verified.update}</p>}
 </section>}
 {operation && <Button tone="quiet" autoFocus className="scroll-mb-16" aria-disabled={operation.signal.aborted} onClick={()=>{
   if(operation.signal.aborted) return;
   operation.abort();
   setMessage("Stopping after the current file operation…");
 }}>Stop backup</Button>}
 {!retryPage && result}
 {warning && (
   <div role="alert" aria-atomic="true" id="backup-integrity" className="text-sm">
     {integrity.mismatched > 0 && <p>Original checksum mismatches ({integrity.mismatched}). Restoring keeps these potentially damaged images. Keep any older backups and run Verify cabinet after recovery.</p>}
     {integrity.unverified > 0 && <p>Images without original checksums ({integrity.unverified}). Changes made before backup cannot be detected.</p>}
   </div>
 )}
 {copy && !cabinet.pieces.length && <Button aria-describedby={restoreDescription || undefined} disabled={busy} onClick={()=>void run(restore)}>Restore into empty cabinet</Button>}
 <Dialog.Close disabled={busy}>Close</Dialog.Close>
 </Dialog.Content></Dialog.Portal></Dialog.Root>
}

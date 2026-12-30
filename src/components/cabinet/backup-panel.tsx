import { pageDigest } from "@/lib/page-digest";
import { auditCabinet } from "@/lib/cabinet-audit";
import { readProgress } from "@/lib/progress";
import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { Database } from "lucide-react";
import { Button } from "./button";
import { useCabinet, pieceBlob, restoreEmptyCabinet } from "@/lib/cabinet-store";
import { readImportArchive, replaceImportArchive } from "@/lib/import-journal";
import { encodeBackup, decodeBackup, type CabinetCopy } from "@/lib/backup";
import { formatBytes } from "@/lib/format";

const keys = ["vitrine-waiting-v1","vitrine-studio-v1","vitrine-notebook-v1","vitrine-progress","vitrine-covers","vitrine-theme","vitrine-blocked-hashes"];
export function BackupPanel({disabled=false, onRepair}: {
 disabled?: boolean;
 onRepair?: (url: string) => void;
}) {
 const cabinet = useCabinet();
 const [copy,setCopy] = useState<CabinetCopy|null>(null);
 const [message,setMessage] = useState("");
 const [busy,setBusy] = useState(false);
 const [storage,setStorage] = useState("");
 async function run(task:()=>Promise<void>){
   setBusy(true); setMessage("Checking cabinet…");
   try {await task()} catch(e){setMessage(e instanceof Error ? e.message : "Backup operation failed.")}
   finally {setBusy(false)}
 }
 const [issues,setIssues]=useState<ReturnType<typeof auditCabinet>>([]);
 const [cancel] = useState(()=>({requested:false}));
 async function verify(){
   cancel.requested=false;
   setIssues([]);
   const {jobs,quarantine}=await readImportArchive();
   const findings=auditCabinet({pages:cabinet.pieces,shelves:cabinet.shelves,jobs,held:quarantine,bookmarks:readProgress().bookmarks});
   let legacy=0, checked=0;
   const inputs = [
     ...cabinet.pieces.map(p=>({...p, blob:pieceBlob(p.id)})),
     ...quarantine.map(q=>q.input),
   ];
   for (let index=0; index<inputs.length; index++){
     if(cancel.requested){ setMessage("Verification cancelled. No data changed."); return; }
     const piece=inputs[index];
     if(piece.originals) inputs.push(...piece.originals);
     const where=(cabinet.shelves.find(s=>s.id===piece.shelfId)?.name ?? "Unknown shelf")+" / "+piece.title;
     if(!piece.blob || !piece.blob.size) {
       findings.push({severity:"error",detail:"Missing image: "+where}); continue;
     }
     if(!piece.sourceDigest) legacy++;
     else if(await pageDigest(piece.blob)!==piece.sourceDigest)
       findings.push({severity:"error",detail:"Checksum mismatch: "+where});
     try {
       const image=await createImageBitmap(piece.blob);
       image.close();
     } catch {
       findings.push({severity:"error",detail:"Unreadable image: "+where});
     }
     checked++;
     if(checked%10===0) setMessage("Checking image "+checked+" of "+inputs.length);
   }
   setIssues(findings);
   setMessage("Checked "+cabinet.pieces.length+" pages and "+(inputs.length-cabinet.pieces.length)+
     " held or original images. "+findings.length+" findings. "+legacy+" without an original checksum.");
 }
 async function backup(){
   const pages = cabinet.pieces.map(p=>{
     const blob=pieceBlob(p.id);
     if(!blob) throw Error("Missing stored image. Backup stopped.");
     return {...p,blob};
   });
   const preferences=Object.fromEntries([...keys,...cabinet.shelves.map(s=>"vitrine-reader:"+s.id)].map(k=>[k,localStorage.getItem(k)]));
   const file=await encodeBackup({pages,shelves:cabinet.shelves,journal:await readImportArchive(),preferences});
   const link=document.createElement("a");
   link.href=URL.createObjectURL(file);
   link.download="Vitrine-"+new Date().toISOString().slice(0,10)+".vitrine";
   link.click(); setTimeout(()=> URL.revokeObjectURL(link.href),60000);
   setMessage("Download requested. Choose the downloaded file below to verify it.");
 }
 async function restore(){
   if(!copy) return;
   const before=await readImportArchive();
   if(cabinet.pieces.length || before.jobs.length || before.quarantine.length) throw Error("Restore requires an empty cabinet. Open a fresh browser profile.");
   const prefKeys=[...keys,...copy.shelves.map(s=>"vitrine-reader:"+s.id)];
   const previous=Object.fromEntries(prefKeys.map(key=>[key,localStorage.getItem(key)]));
   function apply(values: CabinetCopy["preferences"]) {
     for (const key of prefKeys) localStorage.removeItem(key);
     for (const key of prefKeys) {
       const value=values[key];
       if (typeof value==="string") localStorage.setItem(key,value);
     }
   }
   try {
     apply(copy.preferences);
     await replaceImportArchive(copy.journal);
     try {await restoreEmptyCabinet(copy.shelves,copy.pages)}
     catch(e){await replaceImportArchive(before);throw e}
   } catch(error) {
     apply(previous);
     throw error;
   }
   location.reload();
 }
 return <Dialog.Root onOpenChange={open=>{
   if(!open){setCopy(null);setIssues([]);setMessage("");return}
   navigator.storage?.estimate?.().then(({usage,quota})=>{
     if(quota) setStorage(formatBytes(usage??0)+" used of "+formatBytes(quota)+" browser allowance");
   }).catch(()=>{});
 }}>
 <Dialog.Trigger aria-label="Cabinet backup" title="Cabinet backup" disabled={disabled||!cabinet.ready||!!cabinet.error}><Database size={19}/></Dialog.Trigger>
 <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-40 bg-black/60"/>
 <Dialog.Content className="fixed inset-x-4 top-1/2 z-50 mx-auto max-h-[90dvh] max-w-md -translate-y-1/2 overflow-auto rounded-lg bg-surface text-fg p-6 flex flex-col gap-4">
 <Dialog.Title className="font-display text-2xl">Cabinet backup</Dialog.Title>
 <Dialog.Description>Keep a private copy of stored images, reading progress, covers, import records and hidden pages. This file includes source addresses and is unencrypted.</Dialog.Description>
 <p className="text-sm">{cabinet.pieces.length} pages · {storage}</p>
 <Button disabled={busy} onClick={()=>void run(verify)}>Verify cabinet</Button>
 {busy && message.startsWith("Checking image") && <Button tone="quiet" onClick={()=>{cancel.requested=true}}>Stop verification</Button>}
 {issues.length>0 && <ol className="text-sm space-y-2">
  {issues.map(({severity,detail,repairUrl},index)=>(
    <li key={index} className="break-words">
      <b>{severity}</b> {detail}
      {repairUrl && onRepair && (
        <div className="mt-1">
          <Dialog.Close asChild>
            <Button tone="quiet" disabled={busy || disabled} onClick={()=>onRepair(repairUrl)}>
              Repair missing pages
            </Button>
          </Dialog.Close>
        </div>
      )}
    </li>
  ))}
 </ol>}
 <Button disabled={busy} onClick={()=>void run(backup)}>Download backup</Button>
 <label>Verify a trusted backup
 <input type="file" className="block max-w-full p-2 border border-line" accept=".vitrine" onChange={e=>{
 const file=e.target.files?.[0];if(!file)return;
 setCopy(null);e.target.value="";
 void run(async()=>{const data=await decodeBackup(file);setCopy(data);
 setMessage("Verified "+data.pages.length+" pages and "+data.journal.quarantine.length+" hidden images. "+(cabinet.pieces.length?"Restore in a fresh browser profile.":"Restoring will replace reading preferences."))});
 }} disabled={busy}/></label>
 <p role="status">{message}</p>
 {copy && !cabinet.pieces.length && <Button disabled={busy} onClick={()=>void run(restore)}>Restore into empty cabinet</Button>}
 <Dialog.Close disabled={busy}>Close</Dialog.Close>
 </Dialog.Content></Dialog.Portal></Dialog.Root>
}

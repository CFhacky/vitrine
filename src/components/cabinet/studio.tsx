import * as Dialog from "@radix-ui/react-dialog";
import { ArrowDown, ArrowUp, BookMarked, Check, Plus, Trash2, X } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { pieceObjectUrl, useCabinet } from "@/lib/cabinet-store";
import { pageIndex } from "@/lib/page-targets";
import type { Series } from "@/lib/library";
import {
  addChapters, borrowedPages, moveChapter, newVolume, readVolumes, resolveVolume, relinkVolumeChapter, setPageOrder, STUDIO_KEY, type StudioChapter, type Volume,
} from "@/lib/studio";
import { dialogFocus } from "./dialog-focus";
import { Button } from "./button";
import { ExportHistory } from "./export-history";
import { VolumeMatter } from "./volume-matter";
import { VolumeReview } from "./volume-review";
import { PrintSettings } from "./print-settings";
import { ContactSheet } from "./contact-sheet";
import "./studio.css";

type Output = (chapters: StudioChapter[], title: string, print?: Volume["print"], matter?: Volume["matter"]) => Promise<string | undefined>;

export function Studio({series, busy, onPdf, onSave}: {
  series: Series[];
  busy: boolean;
  onPdf: Output;
  onSave: (chapters: StudioChapter[], title: string, includeAddresses: boolean, matter?: Volume["matter"]) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [pdfError, setPdfError] = useState("");
  const failure = useRef<HTMLParagraphElement>(null);
  const [includeAddresses, setIncludeAddresses] = useState(false);
  const [raw, setRaw] = useState<string | null>(null);
  const [projects, setProjects] = useState<Volume[]>([]);
  const [working, setProject] = useState<Volume>(newVolume);
  const [draft, setDraft] = useState(false);
  const [note, setNote] = useState("");
  const [filter, setFilter] = useState("");
  const [writable, setWritable] = useState(false);
  const { pieces } = useCabinet();
  const visibleId = useMemo(() => open ? pageIndex(pieces) : undefined, [open,pieces]);
  const active = series.find(s => s.shelfId === working.shelfId);
  const { rows, pages, missing, conflicts, chapters, updated: project, changes } =
    resolveVolume(working, active, visibleId);
  const selected = new Set(project.items.map(i => i.key));
  const reserved = borrowedPages(project);
  const available = active?.chapters.filter(ch => !selected.has(ch.key)) ?? [];
  const inUse = new Set(available.filter(ch => reserved.size && ch.pieces.some(p => reserved.has(p.id))).map(ch=>ch.key));
  const matching = active?.chapters.filter(ch => ch.label.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  const front = Number(!!project.matter?.front.trim());
  const extra = front + Number(!!project.matter?.back.trim());
  const ready = !!project.title.trim() && chapters.length > 0 && !busy;

  function load(next: Volume) {
    setPdfError("");
    setProject(next);
    setIncludeAddresses(false);
    setFilter("");
    setNote("");
    setDraft(false);
  }
  function edit(next: Volume) {
    setPdfError("");
    setProject(next);
    setDraft(true);
    setNote("");
  }
  const sources = useRef<HTMLDivElement>(null);
  const order = useRef<HTMLOListElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const volumePicker = useRef<HTMLSelectElement>(null);
  const pendingFocus = useRef<number | "sources" | null>(null);

  // Adding a chapter disables its source button. Moves at either edge
  // disable the arrow, and removing a chapter detaches the focused button.
  function editChapters(next: Volume, target: number | "sources") {
    pendingFocus.current = target;
    edit(next);
  }
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target === null || !open) return;
    if (order.current?.contains(document.activeElement) && document.activeElement?.matches("button:enabled")) return;
    const firstAction = (node?: Element | null) =>
      node?.querySelector<HTMLElement>("button:enabled,select:enabled");
    const source = firstAction(sources.current);
    const row = order.current?.children[Math.min(target === "sources" ? 0 : target, working.items.length - 1)];
    const action = target === "sources" ? source ?? firstAction(row) : firstAction(row) ?? source;
    (action ?? search.current)?.focus();
  }, [working, open]);

  function show(next: boolean) {
    setPdfError("");
    setOpen(next);
    setIncludeAddresses(false);
    if (!next) return;
    try {
      const current = localStorage.getItem(STUDIO_KEY);
      const saved = readVolumes(current);
      setWritable(true);
      setProjects(saved);
      if (draft && raw !== current) {
        setWritable(false);
        setNote("Saved volumes changed elsewhere. Reload before saving.");
        return;
      }
      setRaw(current);
      if (!draft) load(saved.find(p => p.id === project.id) ?? saved[0] ?? newVolume(series[0]));
    } catch {
      setWritable(false);
      if (!draft) load(newVolume(series[0]));
      setNote("Saved volumes unavailable. You can still assemble a temporary volume.");
    }
  }
  function persist(next: Volume[], value: Volume, message: string) {
    try {
      if (localStorage.getItem(STUDIO_KEY) !== raw) {
        setNote("Volumes changed elsewhere. Reload before saving.");
        return;
      }
      const json = JSON.stringify(next);
      localStorage.setItem(STUDIO_KEY, json);
      setRaw(json);
      setProjects(next);
      load(value);
      setNote(message);
      return true;
    } catch {
      setNote("Could not save. Check available browser storage.");
    }
  }
  function save() {
    const volume = { ...project, title: project.title.trim(), id: project.id || crypto.randomUUID() };
    persist([volume, ...projects.filter(p => p.id !== volume.id)], volume, "Volume saved on this device.");
  }
  function forget() {
    if (!window.confirm("Delete this saved volume? Chapters stay in your library.")) return;
    const remaining = projects.filter(p => p.id !== project.id);
    // Delete disappears with the last volume. Return to the picker even
    // when another volume remains, so a second Enter cannot delete it.
    if (persist(remaining, remaining[0] ?? newVolume(series[0]), "Volume deleted."))
      volumePicker.current?.focus();
  }
  async function exportVolume(kind: "files" | "pdf") {
    if (!ready) return;
    setOpen(false);
    setPdfError("");
    if (kind === "files") return onSave(chapters,project.title.trim(),includeAddresses,project.matter);
    const error = await onPdf(chapters,project.title.trim(),project.print,project.matter);
    if (error) {
      // Reopen the current draft so retry never reloads an older saved volume.
      setIncludeAddresses(false);
      setPdfError(error);
      setOpen(true);
    }
  }

  return <Dialog.Root open={open} onOpenChange={show}>
    <Dialog.Trigger className="vs-trigger" aria-label="Studio" title="Volume Studio">
      <BookMarked size={19}/><span>Studio</span>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-40 bg-black/60"/>
      <Dialog.Content className="vs-window scroll-py-1" {...dialogFocus}
        onOpenAutoFocus={event => {
          if (!failure.current) return;
          event.preventDefault();
          failure.current.focus({preventScroll: true});
          failure.current.scrollIntoView({block: "start"});
        }}
        onKeyDown={e => e.stopPropagation()} onPaste={e => e.stopPropagation()}>
        <header>
          <div>
            <Dialog.Title className="vt-heading">Volume Studio</Dialog.Title>
            <Dialog.Description>Arrange chapters into a book. Your library order stays unchanged.</Dialog.Description>
          </div>
          <Dialog.Close title="Close Studio" aria-label="Close Studio"><X size={22}/></Dialog.Close>
        </header>
        <div className="vs-fields">
          <label>Saved volumes
            <select ref={volumePicker} value={project.id} onChange={e => {
              if (draft && !window.confirm("Discard unsaved changes?")) return;
              load(projects.find(p => p.id === e.target.value) ?? newVolume(series[0]));
            }}>
              <option value="">New volume</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </label>
          <label>Series
            <select value={project.shelfId} onChange={e => {
              if (project.items.length && !window.confirm("Start a new volume for this series? Unsaved changes will be discarded.")) return;
              load(newVolume(series.find(s => s.shelfId === e.target.value)));
            }}>
              {!active && <option value={project.shelfId}>Series unavailable</option>}
              {series.map(s => <option key={s.shelfId} value={s.shelfId}>{s.name}</option>)}
            </select>
          </label>
          <label>Volume title
            <input value={project.title} maxLength={140} onChange={e => edit({...project,title:e.target.value})}/>
          </label>
        </div>
        <div className="vs-work">
          <section>
            <div className="vs-line">
              <h3>Chapters</h3>
              <button type="button" disabled={!matching.some(c => !selected.has(c.key) && !inUse.has(c.key))}
                onClick={() => editChapters(addChapters(project, matching), "sources")}>Add {filter.trim() ? "matches" : "all"}</button>
            </div>
            <input ref={search} type="search" placeholder="Find a chapter" aria-label="Find a chapter" value={filter}
              onChange={e=>setFilter(e.target.value)}/>
            <div ref={sources} className="vs-list">
              {!matching.length && <p>{series.length ? "No matching chapters." : "Import a series to get started."}</p>}
              {matching.map((ch, i) => <div className="vs-source" key={ch.key}>
                <button aria-label={"Add " + ch.label} aria-describedby={"chapter-info-" + i}
                  disabled={selected.has(ch.key) || inUse.has(ch.key)} onClick={()=>editChapters(addChapters(project,[ch]), "sources")}>
                  {selected.has(ch.key) ? <Check size={17}/> : <Plus size={17}/>}
                  <span>{ch.label}</span>
                </button>
                <small id={"chapter-info-" + i}>{inUse.has(ch.key) ? "Pages in use" : ch.pieces.length + " pp."}</small>
              </div>)}
            </div>
          </section>
          <section>
            <div className="vs-line">
              <h3>Contents</h3>
              <span>{rows.length} chapters · {pages + extra} pages{extra > 0 && " (including text)"}</span>
            </div>
            {changes > 0 && <p>Save volume to update {changes} chapter {changes === 1 ? "reference" : "references"} on this device.</p>}
            {missing > 0 && <p role="alert">Check {missing} missing chapters. Restore, relink or remove them before export.</p>}
            {conflicts > 0 && <p role="alert">Pages changed. Review each flagged chapter in Pages before exporting.</p>}
            <ol ref={order} className="vs-list" aria-label="Volume order">
              {!rows.length && <li>Add chapters to set the reading order.</li>}
              {rows.map(({item,source,chapter,page}, index) => {
                const cover = chapter && pieceObjectUrl(chapter.pieces[0].id);
                return <li className="vs-entry" key={item.key}>
                  {cover && <img src={cover} alt="" loading="lazy" style={{transform:"rotate(" + (chapter?.rotations?.get(chapter.pieces[0].id) ?? 0) + "deg)"}}/>}
                  <div><strong>{item.label}</strong>
                    <small>{chapter ? "p. " + ((page ?? 0) + front) + " · " + (chapter.pieces.length - (chapter.spreads?.length ?? 0)) + " pp." : source ? "Review order" : "Missing"}</small>
                    {!source && active && <select value="" aria-label={"Relink " + item.label}
                      onChange={event => {
                        const to = active.chapters.find(candidate => candidate.key === event.target.value);
                        if (to) editChapters(relinkVolumeChapter(project,index,to), index);
                      }}>
                      <option value="">Keep missing</option>
                      {active.chapters.map((candidate,i) =>
                        <option key={candidate.key} value={candidate.key}
                          disabled={inUse.has(candidate.key) || (candidate.key !== item.key && selected.has(candidate.key))}>
                          {i+1}. {candidate.label} · {candidate.pieces.length} pages
                        </option>)}
                    </select>}
                    {chapter && item.pageOrder && <small>{item.crops || item.rotations || item.spreads || item.placements ? "Edited pages" : "Custom order"}</small>}
                  </div>
                  {source && <ContactSheet source={source} chapter={chapter} available={available} project={project}
                    apply={(ids, rotations, crops, pairs, placements, library) =>
                      edit(setPageOrder(project, source, ids, rotations, crops, pairs, placements, library))} />}
                  <button disabled={!index} aria-label={"Move " + item.label + " up"}
                    onClick={() => editChapters(moveChapter(project,index,-1), index-1)}><ArrowUp size={17}/></button>
                  <button disabled={index === rows.length-1} aria-label={"Move " + item.label + " down"}
                    onClick={() => editChapters(moveChapter(project,index,1), index+1)}><ArrowDown size={17}/></button>
                  <button aria-label={"Remove " + item.label}
                    onClick={()=>editChapters({...project,items:project.items.filter(i=>i.key!==item.key)},index)}><X size={17}/></button>
                </li>;
              })}
            </ol>
          </section>
        </div>
        <PrintSettings chapters={chapters} print={project.print}
          onChange={print => edit({...project,print})}/>
        <label className="vs-addresses">
          <input type="checkbox" checked={includeAddresses} onChange={e=>setIncludeAddresses(e.target.checked)} />
          Include web addresses in Save files metadata. Paths may identify private sources.
        </label>
        <p role="status">{note || (!writable ? "Storage unavailable" : draft ? "Unsaved changes" : "Exports use the latest available pages.")}</p>
        <footer>
          <Button tone="quiet" disabled={!writable || !project.title.trim() || !rows.length} onClick={save}>Save volume</Button>
          {project.id && <button className="vs-delete" disabled={!writable} aria-label="Delete volume" onClick={forget}><Trash2 size={18}/></button>}
          <span/>
          <VolumeMatter value={project.matter} apply={matter => edit({...project,matter})}/>
          <ExportHistory/>
          <VolumeReview chapters={chapters} print={project.print} pageOffset={front}/>
          <Button tone="quiet" disabled={!ready} onClick={()=>void exportVolume("files")}>Save files</Button>
          {pdfError && <p ref={failure} role="alert" tabIndex={-1}
            className="basis-full scroll-m-2 rounded-md border border-danger p-3 wrap-anywhere">
            {pdfError}
          </p>}
          <Button disabled={!ready} onClick={()=>void exportVolume("pdf")}>Export PDF</Button>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

import { createRoot } from "react-dom/client";
import { BackupPanel } from "@/components/cabinet/backup-panel";
import * as cabinet from "@/lib/cabinet-store";
import * as journal from "@/lib/import-journal";
import { copyHeldPage } from "@/lib/pdf-retention";
import { encodeBackup, decodeBackup } from "@/lib/backup";

(window as any).api = { ...cabinet, ...journal, copyHeldPage, encodeBackup, decodeBackup };
cabinet.bootCabinet().then(() => createRoot(document.body).render(<BackupPanel held={{}} />));

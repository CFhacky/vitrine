import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { CabinetApp } from "@/components/cabinet/app";
export const notices = () => toast.getHistory().map(item => item.title);
export { encodeBackup, decodeBackup } from "@/lib/backup";
export { restoreCabinetCopy } from "@/lib/restore-recovery";
export { readImportArchive } from "@/lib/import-journal";
export { changePageLink, readRawCabinet } from "@/lib/cabinet-store";
createRoot(document.getElementById("root")).render(<CabinetApp/>);

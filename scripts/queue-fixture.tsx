import { createRoot } from "react-dom/client";
import { CabinetApp } from "@/components/cabinet/app";
export { restoreCabinetCopy } from "@/lib/restore-recovery";
export { readImportArchive } from "@/lib/import-journal";
export { readRawCabinet } from "@/lib/cabinet-store";
createRoot(document.getElementById("root")).render(<CabinetApp/>);

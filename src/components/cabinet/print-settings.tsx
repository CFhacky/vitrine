import type { StudioChapter as Chapter } from "@/lib/studio";
import { outputPages } from "@/lib/volume-spreads";
import { MARGINS_MM, printPlacement, type PrintPreset } from "@/lib/print-layout";

function printEstimate(chapters: Chapter[], print: PrintPreset) {
  let min = Infinity;
  for (const chapter of chapters) {
    for (const { width, height } of outputPages(chapter)) {
      if (![width, height].every((n) => Number.isFinite(n) && n > 0))
        return "Some dimensions are unknown.";
      min = Math.min(min, printPlacement(width, height, print).ppi);
    }
  }
  if (!Number.isFinite(min)) return "";
  return "Lowest estimated resolution " + (min < 1 ? "under 1" : Math.floor(min)) + " ppi.";
}

export function PrintSettings({
  chapters,
  print,
  onChange,
}: {
  chapters: Chapter[];
  print?: PrintPreset;
  onChange: (print?: PrintPreset) => void;
}) {
  return (
    <section aria-label="PDF settings">
      <div className="vs-fields vs-print">
        <label>
          PDF paper
          <select
            value={print?.paper ?? "image"}
            onChange={(e) => {
              const paper = e.target.value;
              onChange(
                paper === "A4" || paper === "Letter"
                  ? { orientation: "portrait", marginMm: 10, ...print, paper }
                  : undefined,
              );
            }}
          >
            <option value="image">Image size · 1 pt per pixel</option>
            <option value="A4">A4 · 210 × 297 mm</option>
            <option value="Letter">US Letter · 8½ × 11 in</option>
          </select>
        </label>
        {print && (
          <>
            <label>
              Minimum margin
              <select
                value={print.marginMm}
                onChange={(e) =>
                  onChange({
                    ...print,
                    marginMm: Number(e.target.value) as PrintPreset["marginMm"],
                  })
                }
              >
                {MARGINS_MM.map((mm) => (
                  <option key={mm} value={mm}>
                    {mm} mm
                  </option>
                ))}
              </select>
            </label>
            <label>
              Orientation
              <select
                value={print.orientation}
                onChange={(e) =>
                  onChange({ ...print, orientation: e.target.value as PrintPreset["orientation"] })
                }
              >
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
                <option value="auto">Match each image</option>
              </select>
            </label>
          </>
        )}
      </div>
      {print && <p>Each page fits without cropping. {printEstimate(chapters, print)}</p>}
    </section>
  );
}

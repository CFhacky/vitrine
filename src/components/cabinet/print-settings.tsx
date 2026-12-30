import type { StudioChapter as Chapter } from "@/lib/studio";
import { outputPages } from "@/lib/volume-spreads";
import { MARGINS_MM, PAPERS, GUTTERS, printPlacement, type PrintPreset } from "@/lib/print-layout";

const paperLabels = { image: "Image size · 1 pt per pixel", ...PAPERS };
const orientations = { portrait: "Portrait", landscape: "Landscape", auto: "Match each image" };
const bindings = { none: "No gutter", left: "Left on first page", right: "Right on first page" };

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
              const paper = e.target.value as PrintPreset["paper"];
              onChange(
                Object.hasOwn(PAPERS, paper)
                  ? { orientation: "portrait", marginMm: 10, ...print, paper }
                  : undefined,
              );
            }}
          >
            {Object.entries(paperLabels).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
          <span aria-hidden="true">{paperLabels[print?.paper ?? "image"]}</span>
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
                {Object.entries(orientations).map(([value, name]) => (
                  <option key={value} value={value}>{name}</option>
                ))}
              </select>
              <span aria-hidden="true">{orientations[print.orientation]}</span>
            </label>
            <label>
              Duplex binding
              <select
                value={print.binding?.side ?? "none"}
                onChange={(e) => {
                  const side = e.target.value;
                  onChange({
                    ...print,
                    binding:
                      side === "left" || side === "right"
                        ? { side, extraMm: print.binding?.extraMm ?? 10 }
                        : undefined,
                  });
                }}
              >
                {Object.entries(bindings).map(([value, name]) => (
                  <option key={value} value={value}>{name}</option>
                ))}
              </select>
              <span aria-hidden="true">{bindings[print.binding?.side ?? "none"]}</span>
            </label>
            {print.binding && (
              <label>
                Extra inner margin
                <select
                  value={print.binding.extraMm}
                  onChange={(e) => {
                    if (print.binding)
                      onChange({
                        ...print,
                        binding: {
                          ...print.binding,
                          extraMm: Number(e.target.value) as (typeof GUTTERS)[number],
                        },
                      });
                  }}
                >
                  {GUTTERS.map((mm) => (
                    <option key={mm} value={mm}>
                      {mm} mm
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
      </div>
      {print?.binding && (
        <p>
          Inner margins alternate from the first PDF page, including any front text. Use a fixed
          orientation for duplex printing.
        </p>
      )}
      {print && <p>{PAPERS[print.paper]}. Each page fits without cropping. {printEstimate(chapters, print)}</p>}
    </section>
  );
}

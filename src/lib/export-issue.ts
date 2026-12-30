// Only fixed recovery guidance authored by Vitrine may reach the export UI.
// Browser and library exceptions can include private destination paths or URLs.
export class ExportIssue extends Error {}

export function exportMessage(error: unknown, fallback: string): string {
  if (error instanceof ExportIssue) return error.message;
  if (error instanceof DOMException) {
    if (error.name === "QuotaExceededError")
      return "Not enough space to save. Free space or export fewer chapters and retry.";
    if (error.name === "NotAllowedError" || error.name === "SecurityError")
      return "Access denied. Check browser permissions or choose another destination.";
  }
  return fallback;
}

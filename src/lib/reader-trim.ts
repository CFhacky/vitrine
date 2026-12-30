// These display-only limits are shared with backup validation. Never write
// the cropped presentation into a stored image or an export.
export const MAX_READER_TRIM = 12;

export function validReaderTrim(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_READER_TRIM;
}

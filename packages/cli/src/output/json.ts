import type { AuditReport } from "@w2agent/core";

/**
 * Writes the control characters that `JSON.stringify` leaves raw as \uXXXX, so that a terminal does
 * not act on them. The parsed value stays the same. `json` may be any JSON text.
 */
export function escapeControls(json: string): string {
  return json.replace(
    /(?![\t\n\r])[\p{Cc}\p{Bidi_Control}]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function toJson(value: unknown): string {
  return escapeControls(JSON.stringify(value, null, 2));
}

export function formatJson(report: AuditReport): string {
  return toJson(report);
}

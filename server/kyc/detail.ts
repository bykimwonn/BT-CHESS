/**
 * Turning a vendor's rejection into something an operator can act on.
 *
 * A hosted verification vendor answers a bad configuration with a 400 and a body
 * that says *why* — `{"workflow_id":["Invalid pk \"…\" - object does not exist."]}`,
 * `{"detail":"Workflow not found"}`, or an HTML error page from a proxy. That
 * sentence is the whole diagnosis, and it used to go only to the runtime log,
 * leaving `provider_http_400` in the database: an operator looking at the admin
 * card saw a status code and nothing else.
 *
 * So the vendor's message is reduced here to a short, printable fragment and
 * stored alongside the status. It is deliberately lossy: only the first useful
 * string is kept, markup and control characters are removed, and it is capped.
 * Nothing that could carry a token, an email address or a whole request body is
 * preserved verbatim.
 */

/** Long enough for "workflow_id: Invalid pk … object does not exist", short enough for a table cell. */
export const MAX_DETAIL = 120;

/** Request fields whose *name* is the diagnosis, so it is kept in front of the message. */
const FIELD_KEYS = new Set(['workflow_id', 'callback', 'callback_url', 'vendor_data']);

/** Keys that carry the human explanation, in the order vendors tend to use them. */
const DETAIL_KEYS = [
  'detail', 'message', 'error_description', 'error', 'reason', 'description',
  'errors', 'non_field_errors', 'workflow_id', 'callback', 'callback_url', 'vendor_data',
];

function firstString(node: unknown, depth = 0): string {
  if (depth > 3 || node == null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = firstString(item, depth + 1);
      if (found) return found;
    }
    return '';
  }
  if (typeof node === 'object') {
    const record = node as Record<string, unknown>;
    for (const key of DETAIL_KEYS) {
      if (key in record) {
        const found = firstString(record[key], depth + 1);
        // "workflow_id: Invalid pk …" beats "Invalid pk …": the operator needs
        // to know which field the vendor refused, not only why.
        if (found) return FIELD_KEYS.has(key) ? `${key}: ${found}` : found;
      }
    }
    for (const value of Object.values(record)) {
      const found = firstString(value, depth + 1);
      if (found) return found;
    }
  }
  return '';
}

/**
 * @param raw the vendor's raw error body
 * @returns a short printable reason, or `''` when there is nothing useful
 */
export function sanitiseProviderDetail(raw: string): string {
  const text = (raw ?? '').trim();
  if (!text) return '';

  let candidate = text;
  if (/^[[{]/.test(text)) {
    try {
      candidate = firstString(JSON.parse(text)) || text;
    } catch {
      // Not JSON after all (a proxy HTML page, a plain string): fall through.
    }
  }

  return candidate
    .replace(/<[^>]*>/g, ' ')      // HTML from an error page, not markup to store
    .replace(/\s+/g, ' ')          // newlines and tabs make a table row unreadable
    .replace(/[^A-Za-z0-9 .,:;_\-/()?!]/g, '') // drop braces, quotes, controls
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[:;,\-]+$/, '') // a truncated envelope leaves punctuation behind
    .slice(0, MAX_DETAIL)
    .trim()
    .replace(/[:;,\-]+$/, '');
}

/** `provider_http_400` plus the vendor's explanation when there is one. */
export function providerFailureReason(status: number, rawBody: string): string {
  const detail = sanitiseProviderDetail(rawBody);
  return detail ? `provider_http_${status}: ${detail}` : `provider_http_${status}`;
}

// The firm's file server: the full Markdown of one indexed document, at <DESARAM_FILE_SERVER_URL>/doc/<path>.
// Over HTTPS it asks for a read-only key (task/one-repo O5.9). The bridge asks for the document, so Pi never sees
// the key, and the key goes only to this address: never over plain HTTP, and never after a redirect.

// An HTTP header name: letters, digits and hyphens only, so a setting can't add a second header.
const HEADER_NAME = /^[A-Za-z0-9-]+$/;

/**
 * Asks the file server for one document and returns its response. markdownPath is the index record's
 * markdown_path, already checked by the caller. DESARAM_FILE_SERVER_KEY goes in DESARAM_FILE_SERVER_KEY_HEADER,
 * or as "Authorization: Bearer <key>" when that is unset; without a key no header is sent, as through a tunnel.
 * An error never contains the key.
 */
export async function fetchFirmDocument(markdownPath, { fetcher = fetch, timeoutMs = 30_000 } = {}) {
  const base = process.env.DESARAM_FILE_SERVER_URL?.trim();
  if (!base) throw Error('No firm file server is configured (DESARAM_FILE_SERVER_URL)');
  const headers = {};
  const key = process.env.DESARAM_FILE_SERVER_KEY?.trim();
  if (key) {
    if (new URL(base).protocol !== 'https:') throw Error('DESARAM_FILE_SERVER_URL must be an https:// address when DESARAM_FILE_SERVER_KEY is set');
    const header = process.env.DESARAM_FILE_SERVER_KEY_HEADER?.trim() || 'Authorization';
    if (!HEADER_NAME.test(header)) throw Error('DESARAM_FILE_SERVER_KEY_HEADER must be a plain header name, such as Authorization');
    headers[header] = header.toLowerCase() === 'authorization' ? `Bearer ${key}` : key;
  }
  const path = markdownPath.replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  return fetcher(`${base.replace(/\/$/, '')}/doc/${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
}

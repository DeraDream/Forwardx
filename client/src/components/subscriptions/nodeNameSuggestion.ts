/** Split pasted nodes, not commas inside an ALPN parameter or a remark. */
export function splitNodeLinks(value: string): string[] {
  return value.split(/\r?\n|,(?=\s*[a-z][a-z0-9+.-]*:\/\/)/i).map(link => link.trim()).filter(Boolean);
}

function decodeBase64Utf8(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const bytes = Uint8Array.from(atob(padded), character => character.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Read a suggested name without changing either the input value or the URI. */
export function nodeNameSuggestion(link: string): string {
  const value = link.trim();
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  if (!scheme) return "";
  const fragmentStart = value.indexOf("#");
  if (fragmentStart !== -1) {
    const fragment = value.slice(fragmentStart + 1);
    try { return decodeURIComponent(fragment).trim(); }
    catch { return fragment.trim(); } // Incomplete pasted escapes must not crash the dialog.
  }
  try {
    if (scheme === "vmess") {
      const node = JSON.parse(decodeBase64Utf8(value.slice("vmess://".length)));
      return typeof node?.ps === "string" ? node.ps.trim() : "";
    }
    if (scheme === "ssr") {
      const node = decodeBase64Utf8(value.slice("ssr://".length));
      const queryStart = node.indexOf("/?");
      if (queryStart === -1) return "";
      const remarks = new URLSearchParams(node.slice(queryStart + 2)).get("remarks");
      return remarks ? decodeBase64Utf8(remarks).trim() : "";
    }
  } catch { /* An invalid/incomplete URI is validated by the existing save API. */ }
  return "";
}

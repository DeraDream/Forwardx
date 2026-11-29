export const LANDING_SS_METHODS = [
  "aes-128-gcm", "aes-256-gcm", "chacha20-ietf-poly1305",
  "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305",
] as const;

export type LandingSSMethod = typeof LANDING_SS_METHODS[number];

export function landingSSKeyBytes(method: string) {
  return method === "2022-blake3-aes-128-gcm" ? 16
    : method === "2022-blake3-aes-256-gcm" || method === "2022-blake3-chacha20-poly1305" ? 32 : 0;
}

export function landingSSKeyError(method: string, value: string) {
  const bytes = landingSSKeyBytes(method);
  if (!bytes) return null;
  const key = value.trim();
  try {
    const decoded = atob(key);
    if (decoded.length === bytes && btoa(decoded) === key) return null;
  } catch { /* Invalid Base64. */ }
  return `${method} 需要 Base64 编码的 ${bytes} 字节密钥，请使用随机生成或填写正确密钥`;
}

export function landingSSCoreChanged(previous: { protocol: string; method: string; password: string; port: number }, next: typeof previous) {
  return previous.protocol !== next.protocol || previous.method !== next.method
    || previous.password !== next.password || Number(previous.port) !== Number(next.port);
}

// Build app import links only for documented client URL schemes.
function checkedSubscriptionUrl(subscriptionUrl: string) {
  const url = new URL(subscriptionUrl);
  if (!(["http:", "https:"].includes(url.protocol))) throw new Error("订阅地址必须是 HTTP(S)");
  return url.toString();
}

export function egernProfileImportUrl(subscriptionUrl: string, name: string) {
  // https://egernapp.com/docs/url-scheme — configuration profile import.
  return `egern:/profiles/new?name=${encodeURIComponent(name)}&url=${encodeURIComponent(checkedSubscriptionUrl(subscriptionUrl))}`;
}

export function loonSubscriptionImportUrl(subscriptionUrl: string) {
  return `loon://import?sub=${encodeURIComponent(checkedSubscriptionUrl(subscriptionUrl))}`;
}

export function stashSubscriptionImportUrl(subscriptionUrl: string) {
  return `stash://install-config?url=${encodeURIComponent(checkedSubscriptionUrl(subscriptionUrl))}`;
}

export function clashSubscriptionImportUrl(subscriptionUrl: string) {
  return `clash://install-config?url=${encodeURIComponent(checkedSubscriptionUrl(subscriptionUrl))}`;
}

export function shadowrocketSubscriptionImportUrl(subscriptionUrl: string) {
  // Shadowrocket imports the same subscription's V2Ray output, not Clash YAML.
  return `shadowrocket://add/sub://${btoa(checkedSubscriptionUrl(subscriptionUrl))}`;
}

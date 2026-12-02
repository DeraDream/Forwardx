// Loon documents the import URL in the legacy SublinkX client dialog as well.
// No Egern subscription-import URL scheme is verified; do not fabricate one.
function checkedSubscriptionUrl(subscriptionUrl: string) {
  const url = new URL(subscriptionUrl);
  if (!(["http:", "https:"].includes(url.protocol))) throw new Error("订阅地址必须是 HTTP(S)");
  return url.toString();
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

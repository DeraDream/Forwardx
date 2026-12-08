// Build app import links only for documented client URL schemes.
function checkedSubscriptionUrl(subscriptionUrl: string) {
  const url = new URL(subscriptionUrl);
  if (!(["http:", "https:"].includes(url.protocol))) throw new Error("订阅地址必须是 HTTP(S)");
  return url.toString();
}

export function egernProfileImportUrl(subscriptionUrl: string, name: string) {
  // Egern associates /profiles/new with its iOS Universal Link. Unlike the
  // custom scheme, it also has an official web page with a manual-open button
  // if a home-screen web app is not allowed to hand off directly to Egern.
  return `https://egernapp.com/profiles/new?name=${encodeURIComponent(name)}&url=${encodeURIComponent(checkedSubscriptionUrl(subscriptionUrl))}`;
}

export function loonSubscriptionImportUrl(subscriptionUrl: string) {
  return `loon://import?sub=${encodeURIComponent(checkedSubscriptionUrl(subscriptionUrl))}`;
}

export function surgeProfileImportUrl(subscriptionUrl: string) {
  // Surge's documented scheme installs a complete managed configuration,
  // not a module or a node-only subscription. Keep the nested URL intact.
  return `surge:///install-config?url=${encodeURIComponent(checkedSubscriptionUrl(subscriptionUrl))}`;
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

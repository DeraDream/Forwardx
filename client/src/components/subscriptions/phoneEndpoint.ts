// Never show the opaque VMess/SS payload as a hostname: it may contain credentials.
export function phoneEndpoint(uri: string): {host:string; port:string} | null {
  const decode = (value:string) => atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  try {
    if (/^vmess:\/\//i.test(uri)) {
      const node = JSON.parse(decode(uri.slice(8).split(/[?#]/)[0]));
      return typeof node.add === 'string' && node.port ? {host:node.add, port:String(node.port)} : null;
    }
    if (/^ss:\/\//i.test(uri) && !uri.split(/[?#]/)[0].includes('@')) {
      const decoded = decode(uri.slice(5).split(/[?#]/)[0]);
      const separator = decoded.lastIndexOf('@');
      if (separator < 0) return null;
      uri = `ss://${decoded.slice(separator+1)}`;
    }
    const url = new URL(uri);
    return url.hostname && url.port ? {host:url.hostname, port:url.port} : null;
  } catch { return null; }
}

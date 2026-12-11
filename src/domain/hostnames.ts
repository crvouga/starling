/** Put the resource identity in the suffix's first DNS label, keeping one subdomain level. */
export function resourceHostname(identity: string, suffix: string): string {
  const host = `${identity}-${suffix}`.toLowerCase();
  if (!isDnsHostname(suffix) || !isDnsHostname(host) || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(identity.toLowerCase())) {
    throw new Error("Invalid resource hostname");
  }
  return host;
}

export function isDnsHostname(hostname: string): boolean {
  return hostname.length <= 253 && hostname.split(".").length >= 2 && hostname.split(".").every(
    (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
  );
}

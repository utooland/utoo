import { isIP } from "node:net";

interface HmrOriginOptions {
  hostname?: string;
  secure: boolean;
  allowedHmrOrigins?: readonly string[];
}

function parseHttpOrigin(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;

  // A URL with credentials, a path, query or fragment is not an Origin.
  // Allow an explicit default port, which URL.origin omits.
  const raw = value.toLowerCase();
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  if (
    raw === url.origin ||
    (!url.port && raw === `${url.origin}:${defaultPort}`)
  ) {
    return url;
  }
}

/** Check the browser's Origin before either HMR transport upgrades the socket. */
export function isHmrOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
  { hostname, secure, allowedHmrOrigins }: HmrOriginOptions,
): boolean {
  if (!origin || !host) return false;

  const page = parseHttpOrigin(origin);
  const target = parseHttpOrigin(`${secure ? "https" : "http"}://${host}`);
  if (!page || !target) return false;

  if (
    Array.isArray(allowedHmrOrigins) &&
    allowedHmrOrigins.some(
      (value) =>
        typeof value === "string" &&
        parseHttpOrigin(value)?.origin === page.origin,
    )
  ) {
    return true;
  }
  if (page.origin !== target.origin) return false;

  // Matching Origin and Host alone would also trust a DNS rebinding domain.
  const name = target.hostname;
  const ip = name.startsWith("[") ? name.slice(1, -1) : name;
  return (
    name === "localhost" || name === hostname?.toLowerCase() || isIP(ip) !== 0
  );
}

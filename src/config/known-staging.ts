/**
 * Public fingerprints of the current shared staging stack.
 * Used only to refuse accidental production ↔ staging mixes.
 * Names and URLs alone do not prove complete isolation.
 */

export const STAGING_PRODUCT_SUPABASE_REF = 'mrtsjgrsponzqrzptymg';
export const STAGING_STAFF_SUPABASE_REF = 'rjqazivpwvhztgfbqjkq';
export const STAGING_API_HOST = 'mawahib-backend-production.up.railway.app';
export const STAGING_APD_ORIGIN = 'https://admin.mawahib.io';

export const STAGING_PRODUCT_SUPABASE_URL = `https://${STAGING_PRODUCT_SUPABASE_REF}.supabase.co`;
export const STAGING_STAFF_SUPABASE_URL = `https://${STAGING_STAFF_SUPABASE_REF}.supabase.co`;
export const STAGING_API_BASE_URL = `https://${STAGING_API_HOST}/api/v1`;

const LOCAL_HOST = /^(localhost|127\.0\.0\.1)$/i;

export function isLocalhostHost(hostname: string): boolean {
  return LOCAL_HOST.test(hostname.trim());
}

export function hostnameOf(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const value = raw.trim();
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    // Prisma URLs sometimes include query params URL parsing rejects; fall back.
    const match = value.match(/@([^/:?]+)(?::\d+)?(?:\/|\?|$)/);
    return match?.[1]?.toLowerCase() ?? null;
  }
}

export function mentionsStagingProduct(value: string | undefined): boolean {
  if (!value) return false;
  const lower = value.toLowerCase();
  return (
    lower.includes(STAGING_PRODUCT_SUPABASE_REF) ||
    lower.includes(STAGING_API_HOST.toLowerCase())
  );
}

export function mentionsStagingStaff(value: string | undefined): boolean {
  if (!value) return false;
  return value.toLowerCase().includes(STAGING_STAFF_SUPABASE_REF);
}

/** Best-effort project ref from a Supabase hostname. */
export function supabaseProjectRefFromHost(hostname: string | null): string | null {
  if (!hostname) return null;
  const direct = hostname.match(/^([a-z0-9]+)\.supabase\.co$/i);
  if (direct) return direct[1]!.toLowerCase();
  const db = hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
  if (db) return db[1]!.toLowerCase();
  return null;
}

/**
 * Project ref from a Postgres URL host or pooler username (`postgres.<ref>`).
 * Returns null when the shape is unrecognized.
 */
export function supabaseProjectRefFromDatabaseUrl(
  databaseUrl: string | undefined,
): string | null {
  if (!databaseUrl?.trim()) return null;
  const hostRef = supabaseProjectRefFromHost(hostnameOf(databaseUrl));
  if (hostRef) return hostRef;
  try {
    const parsed = new URL(databaseUrl.trim());
    const user = decodeURIComponent(parsed.username || '');
    const poolerUser = user.match(/^postgres\.([a-z0-9]+)$/i);
    if (poolerUser && /\.pooler\.supabase\./i.test(parsed.hostname)) {
      return poolerUser[1]!.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

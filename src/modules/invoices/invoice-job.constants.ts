/** Must exceed invoice claim staleness (2m) so a reclaimed job can take over. */
export const JOB_CLAIM_STALE_MS = 5 * 60 * 1000;

export const MAX_INVOICE_JOB_ATTEMPTS = 8;

export const INVOICE_JOB_IN_PROGRESS_DELAY_MS = 150_000;

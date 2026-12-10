import { ConflictException, HttpException } from '@nestjs/common';

export const WORK_REQUEST_CHANGED = 'WORK_REQUEST_CHANGED';
export const APP_UPDATE_REQUIRED = 'APP_UPDATE_REQUIRED';

/**
 * Older apps never send the displayed revision, so they cannot prove which
 * terms the user saw. They show `message` as-is, hence both languages.
 */
export function appUpdateRequired(): HttpException {
  return new HttpException(
    {
      statusCode: 426,
      code: APP_UPDATE_REQUIRED,
      message:
        'Update Mawahib to continue with this request. حدّث تطبيق مواهب لمتابعة هذا الطلب.',
    },
    426,
  );
}

export function workRequestChanged(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: WORK_REQUEST_CHANGED,
    message: 'This request changed. Refresh and try again.',
  });
}

/** Lock timeouts, deadlocks, and serialization failures surface as a refresh conflict. */
export function asWorkRequestConflict(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return err;
  const code = (err as { code?: unknown }).code;
  const meta = (err as { meta?: { code?: unknown } }).meta;
  const raw = (err as { message?: unknown }).message;
  const message = typeof raw === 'string' ? raw : '';
  if (
    code === 'P2034' ||
    code === '40P01' ||
    code === '40001' ||
    meta?.code === '40P01' ||
    meta?.code === '40001' ||
    /deadlock detected|could not serialize access/i.test(message)
  ) {
    return workRequestChanged();
  }
  return err;
}

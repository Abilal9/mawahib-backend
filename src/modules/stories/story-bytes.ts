export const STORY_MAX_BYTES = 8 * 1024 * 1024;

export type StoryImageKind = 'jpeg' | 'png' | 'webp';

/** True when the buffer is a HEIC/HEIF ISO BMFF file, including a mislabeled one. */
export function isHeicFamily(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  if (bytes.subarray(4, 8).toString('ascii') !== 'ftyp') return false;
  const brand = bytes.subarray(8, 12).toString('ascii').toLowerCase();
  return (
    brand.startsWith('hei') ||
    brand.startsWith('hev') ||
    brand === 'mif1' ||
    brand === 'msf1' ||
    brand === 'avif'
  );
}

export function detectStoryImage(bytes: Buffer): StoryImageKind | null {
  if (bytes.length < 12 || bytes.length > STORY_MAX_BYTES) return null;
  if (isHeicFamily(bytes)) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.subarray(0, 8).equals(png)) return 'png';
  if (
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export function mimeForStoryImage(kind: StoryImageKind): string {
  if (kind === 'png') return 'image/png';
  if (kind === 'webp') return 'image/webp';
  return 'image/jpeg';
}

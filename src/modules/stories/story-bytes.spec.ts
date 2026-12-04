import { ForbiddenException } from '@nestjs/common';
import type { Response } from 'express';
import { SupabaseService } from '../../infrastructure/supabase/supabase.service';
import { applyNoStore } from './stories.controller';
import { detectStoryImage, isHeicFamily } from './story-bytes';

describe('story image bytes', () => {
  it('accepts jpeg, png, and webp magic bytes', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const webp = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([0, 0, 0, 0]),
      Buffer.from('WEBP'),
    ]);
    expect(detectStoryImage(jpeg)).toBe('jpeg');
    expect(detectStoryImage(png)).toBe('png');
    expect(detectStoryImage(webp)).toBe('webp');
  });

  it('rejects HEIC bytes even when they are not named as HEIC', () => {
    const heic = Buffer.alloc(12);
    heic.write('ftyp', 4, 'ascii');
    heic.write('heic', 8, 'ascii');
    expect(isHeicFamily(heic)).toBe(true);
    expect(detectStoryImage(heic)).toBeNull();
  });

  it('refuses to sign the stories bucket', async () => {
    const service = Object.create(SupabaseService.prototype) as SupabaseService;
    await expect(service.createSignedReadUrl('stories', 'owner/file.jpg')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('tells browsers and shared caches not to store a story response', () => {
    const headers = new Map<string, string>();
    const response = {
      setHeader: (name: string, value: string) => headers.set(name, value),
      removeHeader: (name: string) => headers.delete(name),
    };
    applyNoStore(response as unknown as Response);
    expect(headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
    expect(headers.get('Pragma')).toBe('no-cache');
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headers.has('ETag')).toBe(false);
    expect(headers.has('Last-Modified')).toBe(false);
  });
});

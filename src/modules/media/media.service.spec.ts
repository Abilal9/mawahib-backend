import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { MediaPurpose, MediaStatus } from '@prisma/client';
import { MediaService } from './media.service';
import { MEDIA_ASSET_REPOSITORY } from './repositories/media-asset.repository';
import { SupabaseService } from '../../infrastructure/supabase/supabase.service';

describe('MediaService', () => {
  let service: MediaService;
  const mediaRepo = {
    createPending: jest.fn(),
    findById: jest.fn(),
    findOwnedById: jest.fn(),
    markReady: jest.fn(),
    markFailed: jest.fn(),
    findReadyOwnedByIds: jest.fn(),
  };
  const supabase = {
    createSignedUpload: jest.fn(),
    objectExists: jest.fn(),
    getStoredObjectMeta: jest.fn(),
    createSignedReadUrl: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MediaService,
        { provide: MEDIA_ASSET_REPOSITORY, useValue: mediaRepo },
        { provide: SupabaseService, useValue: supabase },
      ],
    }).compile();
    service = module.get(MediaService);
  });

  it('rejects unsupported mime for avatar', async () => {
    await expect(
      service.createUploadSession('user-1', {
        purpose: MediaPurpose.avatar,
        mimeType: 'application/pdf',
        byteSize: 1000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('routes work_request uploads to the private work-requests bucket', async () => {
    mediaRepo.createPending.mockImplementation(
      (input: Record<string, unknown>) => Promise.resolve({ ...input }),
    );
    supabase.createSignedUpload.mockResolvedValue({
      path: 'p',
      token: 'tok',
      signedUrl: 'https://example.com/upload',
    });

    await service.createUploadSession('user-1', {
      purpose: MediaPurpose.work_request,
      mimeType: 'application/pdf',
      byteSize: 1000,
      fileName: 'brief.pdf',
    });

    expect(mediaRepo.createPending).toHaveBeenCalledWith(
      expect.objectContaining({
        bucket: 'work-requests',
        purpose: MediaPurpose.work_request,
      }),
    );
    await expect(
      service.createUploadSession('user-1', {
        purpose: MediaPurpose.work_request,
        mimeType: 'image/webp',
        byteSize: 1000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.createUploadSession('user-1', {
        purpose: MediaPurpose.work_request,
        mimeType: 'application/pdf',
        byteSize: 21 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never lets clients upload invoice media', async () => {
    await expect(
      service.createUploadSession('user-1', {
        purpose: MediaPurpose.invoice,
        mimeType: 'application/pdf',
        byteSize: 1000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mediaRepo.createPending).not.toHaveBeenCalled();
  });

  it('creates upload session', async () => {
    const asset = {
      id: 'media-1',
      ownerId: 'user-1',
      bucket: 'avatars',
      objectKey: 'user-1/media-1.jpg',
      mimeType: 'image/jpeg',
      byteSize: BigInt(1000),
      purpose: MediaPurpose.avatar,
      status: MediaStatus.pending,
      width: null,
      height: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mediaRepo.createPending.mockResolvedValue(asset);
    supabase.createSignedUpload.mockResolvedValue({
      path: asset.objectKey,
      token: 'tok',
      signedUrl: 'https://example.com/upload',
    });

    const session = await service.createUploadSession('user-1', {
      purpose: MediaPurpose.avatar,
      mimeType: 'image/jpeg',
      byteSize: 1000,
      fileName: 'pic.jpg',
    });

    expect(session.uploadUrl).toContain('https://');
    expect(session.token).toBe('tok');
    expect(mediaRepo.createPending).toHaveBeenCalled();
  });

  it('stores resized pixel size on the pending asset', async () => {
    mediaRepo.createPending.mockResolvedValue({
      id: 'media-1',
      ownerId: 'user-1',
      bucket: 'avatars',
      objectKey: 'user-1/media-1.jpg',
      mimeType: 'image/jpeg',
      byteSize: BigInt(1000),
      purpose: MediaPurpose.avatar,
      status: MediaStatus.pending,
      width: 512,
      height: 384,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    supabase.createSignedUpload.mockResolvedValue({
      path: 'user-1/media-1.jpg',
      token: 'tok',
      signedUrl: 'https://example.com/upload',
    });

    await service.createUploadSession('user-1', {
      purpose: MediaPurpose.avatar,
      mimeType: 'image/jpeg',
      byteSize: 1000,
      fileName: 'pic.jpg',
      width: 512,
      height: 384,
    });

    expect(mediaRepo.createPending).toHaveBeenCalledWith(
      expect.objectContaining({ width: 512, height: 384 }),
    );
  });

  it('completes upload when object exists', async () => {
    const asset = {
      id: 'media-1',
      ownerId: 'user-1',
      bucket: 'avatars',
      objectKey: 'user-1/media-1.jpg',
      mimeType: 'image/jpeg',
      byteSize: BigInt(1000),
      purpose: MediaPurpose.avatar,
      status: MediaStatus.pending,
      width: null,
      height: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mediaRepo.findOwnedById.mockResolvedValue(asset);
    supabase.getStoredObjectMeta.mockResolvedValue({
      byteSize: 1000,
      mimeType: 'image/jpeg',
    });
    mediaRepo.markReady.mockResolvedValue({
      ...asset,
      status: MediaStatus.ready,
    });
    supabase.createSignedReadUrl.mockResolvedValue(
      'https://example.com/avatars/x.jpg',
    );

    const ready = await service.completeUpload('user-1', 'media-1');
    expect(ready.status).toBe('ready');
    expect(ready.url).toContain('https://');
    expect(mediaRepo.markFailed).not.toHaveBeenCalled();
  });

  it('completes a story upload without returning a read url', async () => {
    const asset = {
      id: 'media-story',
      ownerId: 'user-1',
      bucket: 'stories',
      objectKey: 'user-1/media-story.jpg',
      mimeType: 'image/jpeg',
      byteSize: BigInt(1000),
      purpose: MediaPurpose.story,
      status: MediaStatus.pending,
      width: null,
      height: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mediaRepo.findOwnedById.mockResolvedValue(asset);
    supabase.getStoredObjectMeta.mockResolvedValue({
      byteSize: 1000,
      mimeType: 'image/jpeg',
    });
    mediaRepo.markReady.mockResolvedValue({
      ...asset,
      status: MediaStatus.ready,
    });

    const ready = await service.completeUpload('user-1', 'media-story');
    expect(ready.status).toBe('ready');
    expect(ready.url).toBeNull();
    expect(supabase.createSignedReadUrl).not.toHaveBeenCalled();
    expect(mediaRepo.markFailed).not.toHaveBeenCalled();
  });

  it('rejects an upload whose stored size does not match the session', async () => {
    mediaRepo.findOwnedById.mockResolvedValue({
      id: 'media-1',
      ownerId: 'user-1',
      bucket: 'messages',
      objectKey: 'user-1/media-1.jpg',
      mimeType: 'image/jpeg',
      byteSize: BigInt(1000),
      purpose: MediaPurpose.message,
      status: MediaStatus.pending,
      width: null,
      height: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    supabase.getStoredObjectMeta.mockResolvedValue({
      byteSize: 50,
      mimeType: 'image/jpeg',
    });

    await expect(service.completeUpload('user-1', 'media-1')).rejects.toThrow(
      /size does not match/,
    );
    expect(mediaRepo.markFailed).toHaveBeenCalledWith('media-1');
    expect(mediaRepo.markReady).not.toHaveBeenCalled();
  });

  it('rejects an upload whose stored type does not match the session', async () => {
    mediaRepo.findOwnedById.mockResolvedValue({
      id: 'media-1',
      ownerId: 'user-1',
      bucket: 'messages',
      objectKey: 'user-1/media-1.jpg',
      mimeType: 'image/jpeg',
      byteSize: BigInt(1000),
      purpose: MediaPurpose.message,
      status: MediaStatus.pending,
      width: null,
      height: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    supabase.getStoredObjectMeta.mockResolvedValue({
      byteSize: 1000,
      mimeType: 'application/pdf',
    });

    await expect(service.completeUpload('user-1', 'media-1')).rejects.toThrow(
      /type does not match/,
    );
    expect(mediaRepo.markFailed).toHaveBeenCalledWith('media-1');
    expect(mediaRepo.markReady).not.toHaveBeenCalled();
  });
});

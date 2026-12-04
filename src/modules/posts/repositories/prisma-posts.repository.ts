import { Injectable, NotFoundException } from '@nestjs/common';
import {
  MediaPurpose,
  MediaStatus,
  PostVisibility,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { assertAssetAttachable } from '../../account-deletion/asset-attachment';
import { assertPairOpen } from '../../user-blocks/pair-block';
import { SaveCursor } from '../../../common/save-cursor';
import { savedPostWhere } from '../saved-post.query';
import { visiblePostsWhere } from '../visible-post-count';
import {
  CreatePostInput,
  FeedPoolCursor,
  LikePoolCursor,
  PostAuthor,
  PostCommentWithAuthor,
  PostLikeWithUser,
  PostsRepository,
  PostWithRelations,
} from './posts.repository';

const postInclude = {
  author: { include: { profile: true } },
  media: {
    include: { mediaAsset: true },
    orderBy: { position: 'asc' as const },
  },
} satisfies Prisma.PostInclude;

const commentInclude = {
  author: { include: { profile: true } },
} satisfies Prisma.PostCommentInclude;

function visibleCommentWhere(
  postId: string,
  viewerId: string,
): Prisma.PostCommentWhereInput {
  return {
    postId,
    deletedAt: null,
    OR: [{ staffHiddenAt: null }, { authorId: viewerId }],
  };
}

function cursorWhere(
  cursor: FeedPoolCursor | null,
): Prisma.PostWhereInput | undefined {
  if (!cursor) return undefined;
  const createdAt = new Date(cursor.createdAt);
  return {
    OR: [
      { createdAt: { lt: createdAt } },
      { createdAt, id: { lt: cursor.id } },
    ],
  };
}

@Injectable()
export class PrismaPostsRepository implements PostsRepository {
  constructor(private readonly prisma: PrismaService) {}

  create(input: CreatePostInput): Promise<PostWithRelations> {
    const write = (tx: Prisma.TransactionClient | PrismaService) =>
      tx.post.create({
        data: {
          id: input.id,
          authorId: input.authorId,
          text: input.text,
          visibility: input.visibility,
          media: {
            create: input.media.map((m) => ({
              mediaAssetId: m.mediaAssetId,
              position: m.position,
            })),
          },
        },
        include: postInclude,
      });
    if (!input.media.length) return write(this.prisma);
    return this.prisma.$transaction(async (tx) => {
      await assertAssetAttachable(tx, input.media.map((item) => item.mediaAssetId));
      return write(tx);
    });
  }

  async idsHiddenFromViewer(postIds: string[], viewerId: string): Promise<string[]> {
    if (postIds.length === 0) return [];
    const rows = await this.prisma.post.findMany({
      where: {
        id: { in: postIds },
        staffHiddenAt: { not: null },
        authorId: { not: viewerId },
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  findById(id: string): Promise<PostWithRelations | null> {
    return this.prisma.post.findFirst({
      where: { id, deletedAt: null },
      include: postInclude,
    });
  }

  softDelete(id: string, deletedAt: Date): Promise<PostWithRelations | null> {
    return this.prisma.post
      .update({
        where: { id },
        data: { deletedAt },
        include: postInclude,
      })
      .catch(() => null);
  }

  async listPool(input: {
    authorIds: string[];
    visibilities: PostVisibility[];
    cursor: FeedPoolCursor | null;
    take: number;
    excludeAuthorIds?: string[];
    discoveryMode?: boolean;
  }): Promise<PostWithRelations[]> {
    const where: Prisma.PostWhereInput = {
      deletedAt: null,
      staffHiddenAt: null,
      visibility: { in: input.visibilities },
      author: { deletedAt: null },
      ...(cursorWhere(input.cursor) ?? {}),
    };

    if (input.discoveryMode) {
      where.authorId = {
        notIn:
          input.excludeAuthorIds && input.excludeAuthorIds.length > 0
            ? input.excludeAuthorIds
            : ['00000000-0000-0000-0000-000000000000'],
      };
    } else {
      if (input.authorIds.length === 0) return [];
      where.authorId = { in: input.authorIds };
    }

    return this.prisma.post.findMany({
      where,
      include: postInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: input.take,
    });
  }

  async listByAuthor(
    authorId: string,
    cursor: FeedPoolCursor | null,
    take: number,
    viewerId: string,
    connected: boolean,
  ): Promise<PostWithRelations[]> {
    const where: Prisma.PostWhereInput = {
      ...visiblePostsWhere({
        authorIds: [authorId],
        viewerId,
        peerIds: authorId === viewerId || connected ? [authorId] : [],
      }),
      ...(cursorWhere(cursor) ?? {}),
    };
    return this.prisma.post.findMany({
      where,
      include: postInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
    });
  }

  countLikes(postId: string): Promise<number> {
    return this.prisma.postLike.count({ where: { postId } });
  }

  countComments(postId: string, viewerId: string): Promise<number> {
    return this.prisma.postComment.count({
      where: visibleCommentWhere(postId, viewerId),
    });
  }

  findLike(postId: string, userId: string) {
    return this.prisma.postLike.findUnique({
      where: { postId_userId: { postId, userId } },
    });
  }

  createLike(postId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: postId },
        select: { authorId: true },
      });
      if (!post) throw new NotFoundException('Post not found');
      if (post.authorId !== userId) await assertPairOpen(tx, userId, post.authorId);
      return tx.postLike.create({ data: { postId, userId } });
    });
  }

  async deleteLike(postId: string, userId: string): Promise<void> {
    await this.prisma.postLike
      .delete({ where: { postId_userId: { postId, userId } } })
      .catch(() => undefined);
  }

  findSave(postId: string, userId: string) {
    return this.prisma.postSave.findUnique({
      where: { postId_userId: { postId, userId } },
    });
  }

  createSave(postId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: postId },
        select: { authorId: true },
      });
      if (!post) throw new NotFoundException('Post not found');
      if (post.authorId !== userId) await assertPairOpen(tx, userId, post.authorId);
      return tx.postSave.create({ data: { postId, userId } });
    });
  }

  async deleteSave(postId: string, userId: string): Promise<void> {
    await this.prisma.postSave.deleteMany({
      where: { postId, userId },
    });
  }

  listLikesForPosts(postIds: string[], userId: string) {
    if (postIds.length === 0) return Promise.resolve([]);
    return this.prisma.postLike.findMany({
      where: { userId, postId: { in: postIds } },
      select: { postId: true },
    });
  }

  listSavesForPosts(postIds: string[], userId: string) {
    if (postIds.length === 0) return Promise.resolve([]);
    return this.prisma.postSave.findMany({
      where: { userId, postId: { in: postIds } },
      select: { postId: true },
    });
  }

  listSaved(
    viewerId: string,
    peerIds: string[],
    cursor: FeedPoolCursor | null,
    take: number,
  ) {
    const saveCursor: SaveCursor | null = cursor
      ? { createdAt: cursor.createdAt, id: cursor.id }
      : null;
    return this.prisma.postSave.findMany({
      where: savedPostWhere(viewerId, peerIds, saveCursor),
      include: { post: { include: postInclude } },
      orderBy: [{ createdAt: 'desc' }, { postId: 'desc' }],
      take,
    });
  }

  async countLikesForPosts(postIds: string[]) {
    if (postIds.length === 0) return [];
    const rows = await this.prisma.postLike.groupBy({
      by: ['postId'],
      where: { postId: { in: postIds } },
      _count: { _all: true },
    });
    return rows.map((r) => ({ postId: r.postId, _count: r._count._all }));
  }

  async countCommentsForPosts(postIds: string[], viewerId: string) {
    if (postIds.length === 0) return [];
    const rows = await this.prisma.postComment.groupBy({
      by: ['postId'],
      where: {
        postId: { in: postIds },
        deletedAt: null,
        OR: [{ staffHiddenAt: null }, { authorId: viewerId }],
      },
      _count: { _all: true },
    });
    return rows.map((r) => ({ postId: r.postId, _count: r._count._all }));
  }

  listComments(
    postId: string,
    cursor: FeedPoolCursor | null,
    take: number,
    viewerId: string,
  ): Promise<PostCommentWithAuthor[]> {
    const where: Prisma.PostCommentWhereInput = visibleCommentWhere(postId, viewerId);
    if (cursor) {
      const createdAt = new Date(cursor.createdAt);
      // ASC conversation order: page forward to newer comments.
      // Keep the hidden-comment OR; the cursor is a separate AND.
      where.AND = [
        {
          OR: [
            { createdAt: { gt: createdAt } },
            { createdAt, id: { gt: cursor.id } },
          ],
        },
      ];
    }
    return this.prisma.postComment.findMany({
      where,
      include: commentInclude,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  listLikes(
    postId: string,
    cursor: LikePoolCursor | null,
    take: number,
  ): Promise<PostLikeWithUser[]> {
    const where: Prisma.PostLikeWhereInput = {
      postId,
      user: { deletedAt: null },
    };
    if (cursor) {
      const createdAt = new Date(cursor.createdAt);
      where.OR = [
        { createdAt: { lt: createdAt } },
        { createdAt, userId: { lt: cursor.userId } },
      ];
    }
    return this.prisma.postLike.findMany({
      where,
      include: { user: { include: { profile: true } } },
      orderBy: [{ createdAt: 'desc' }, { userId: 'desc' }],
      take,
    });
  }

  createComment(input: {
    id: string;
    postId: string;
    authorId: string;
    text: string;
  }): Promise<PostCommentWithAuthor> {
    return this.prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: input.postId },
        select: { authorId: true },
      });
      if (!post) throw new NotFoundException('Post not found');
      if (post.authorId !== input.authorId) {
        await assertPairOpen(tx, input.authorId, post.authorId);
      }
      return tx.postComment.create({
        data: input,
        include: commentInclude,
      });
    });
  }

  findCommentById(id: string): Promise<PostCommentWithAuthor | null> {
    return this.prisma.postComment.findFirst({
      where: { id, deletedAt: null },
      include: commentInclude,
    });
  }

  softDeleteComment(
    id: string,
    deletedAt: Date,
  ): Promise<PostCommentWithAuthor | null> {
    return this.prisma.postComment
      .update({
        where: { id },
        data: { deletedAt },
        include: commentInclude,
      })
      .catch(() => null);
  }

  findUserAuthor(userId: string): Promise<PostAuthor | null> {
    return this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      include: { profile: true },
    });
  }

  findMediaAssetsReadyOwned(ownerId: string, mediaAssetIds: string[]) {
    if (mediaAssetIds.length === 0) return Promise.resolve([]);
    return this.prisma.mediaAsset.findMany({
      where: {
        id: { in: mediaAssetIds },
        ownerId,
        status: MediaStatus.ready,
        deletedAt: null,
        purpose: MediaPurpose.post,
      },
    });
  }

  async incrementPostsCount(userId: string, delta: number): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { postsCount: { increment: delta } },
    });
  }

  async listActiveConnectionPeerIds(userId: string): Promise<string[]> {
    const rows = await this.prisma.connection.findMany({
      where: {
        endedAt: null,
        OR: [{ userLowId: userId }, { userHighId: userId }],
      },
      select: { userLowId: true, userHighId: true },
    });
    return rows.map((r) =>
      r.userLowId === userId ? r.userHighId : r.userLowId,
    );
  }

  listPendingRequestsForViewer(viewerId: string) {
    return this.prisma.connectionRequest.findMany({
      where: {
        status: 'pending',
        OR: [{ fromUserId: viewerId }, { toUserId: viewerId }],
      },
      select: { id: true, fromUserId: true, toUserId: true },
    });
  }
}

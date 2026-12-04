export type FeedSourceDto = 'self' | 'connection' | 'discovery';

export type RelationshipStatusDto =
  | 'self'
  | 'none'
  | 'outgoing'
  | 'incoming'
  | 'connected';

export class FeedAuthorDto {
  id!: string;
  username!: string;
  displayName!: string;
  avatarUrl!: string | null;
  accountType!: string;
  title!: string | null;
  isVerified!: boolean;
  locationCity!: string | null;
  locationCountry!: string | null;
  /** False when the viewer must not open this person's profile. Omitted means yes. */
  profileNavigable?: boolean;
}

export class FeedRelationshipDto {
  status!: RelationshipStatusDto;
  connectionRequestId!: string | null;
}

export class FeedMediaDto {
  mediaAssetId!: string;
  url!: string | null;
  position!: number;
}

export class FeedEngagementDto {
  likeCount!: number;
  commentCount!: number;
  isLiked!: boolean;
  isSaved!: boolean;
}

export class FeedPostDto {
  id!: string;
  feedSource!: FeedSourceDto;
  author!: FeedAuthorDto;
  relationship!: FeedRelationshipDto;
  text!: string;
  visibility!: string;
  /** Set only for the author when Mawahib has hidden this post. */
  moderation!: { hiddenByMawahib: true } | null;
  media!: FeedMediaDto[];
  engagement!: FeedEngagementDto;
  createdAt!: string;
  updatedAt!: string;
  /** Present on saved-list items. Save time, not post creation time. */
  savedAt?: string;
  /** Saved row kept without the restricted description or media. */
  unavailable?: boolean;
}

export class FeedPageDto {
  items!: FeedPostDto[];
  nextCursor!: string | null;
  hasMore!: boolean;
}

export class SavedPostsPageDto {
  items!: FeedPostDto[];
  nextCursor!: string | null;
  hasMore!: boolean;
}

export class PostCommentDto {
  id!: string;
  postId!: string;
  text!: string;
  createdAt!: string;
  /** Set only for the comment author when Mawahib has hidden this comment. */
  moderation!: { hiddenByMawahib: true } | null;
  author!: FeedAuthorDto;
  /** True when viewer is the comment author or the post owner. */
  canDelete!: boolean;
}

export class CommentsPageDto {
  items!: PostCommentDto[];
  nextCursor!: string | null;
  hasMore!: boolean;
}

export class PostLikersPageDto {
  items!: FeedAuthorDto[];
  nextCursor!: string | null;
  hasMore!: boolean;
}

export class EngagementMutationDto {
  likeCount!: number;
  commentCount!: number;
  isLiked!: boolean;
  isSaved!: boolean;
}

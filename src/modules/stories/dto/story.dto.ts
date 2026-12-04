import { IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';

export class PublishStoryDto {
  @IsUUID()
  mediaAssetId!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_-]+$/)
  clientKey!: string;
}

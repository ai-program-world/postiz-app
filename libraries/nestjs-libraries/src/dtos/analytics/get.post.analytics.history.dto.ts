import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

export class GetPostAnalyticsHistoryDto {
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  startDate: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  endDate: string;

  // IANA name (Asia/Taipei): days are cut at midnight in this timezone
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  timezone: string;
}

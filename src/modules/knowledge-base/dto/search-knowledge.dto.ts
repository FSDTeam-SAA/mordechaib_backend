import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Body of the AI service's knowledge search (vectors don't fit a query string). */
export class SearchKnowledgeDto {
  @ApiProperty({ type: String })
  @IsMongoId()
  requesterUserId!: string;

  @ApiProperty({ type: [Number], description: 'Query embedding' })
  @IsArray()
  @ArrayMinSize(8)
  @ArrayMaxSize(4_096)
  @IsNumber({ allowNaN: false, allowInfinity: false }, { each: true })
  embedding!: number[];

  @ApiProperty({ example: 'text-embedding-3-small' })
  @IsString()
  @MaxLength(100)
  embeddingModel!: string;

  @ApiPropertyOptional({ default: 5, minimum: 1, maximum: 20 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

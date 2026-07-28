import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsInt,
  Min,
} from 'class-validator';

export class FileProcessStatusDto {
  @IsArray()
  @ArrayNotEmpty()
  // Bounded so a single poll cannot ask about the whole table; the service
  // clamps again on its own side.
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  fileProcessIds: number[];
}

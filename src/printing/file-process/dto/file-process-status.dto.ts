import { IsArray, IsNumber } from 'class-validator';

export class FileProcessStatusDto {
  @IsArray()
  @IsNumber({}, { each: true })
  fileProcessIds: number[];
}

import { IsNotEmpty, IsString, IsInt } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreatePrintingPointDto {
  @ApiProperty({ description: 'Name of the printing point' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ description: 'ID of the associated varsity' })
  @IsNotEmpty()
  @IsInt()
  varsityId: number;
}

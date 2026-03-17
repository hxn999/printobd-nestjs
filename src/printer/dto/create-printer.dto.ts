import { IsNotEmpty, IsString, IsInt, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreatePrinterDto {
  @ApiProperty({ description: 'Name of the printer' })
  @IsNotEmpty()
  @IsString()
  name: string;

  @ApiProperty({ description: 'ID of the associated printing point' })
  @IsNotEmpty()
  @IsInt()
  printingPointId: number;

  @ApiPropertyOptional({ description: 'ID of the connected user (optional)' })
  @IsOptional()
  @IsInt()
  connectedUserId?: number;
}

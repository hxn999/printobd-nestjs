import { IsString, IsNotEmpty, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreatePermissionDto {
  @ApiProperty({ example: 'CREATE_USER' })
  @IsString()
  @IsNotEmpty()
  code: string;

  @ApiProperty({ example: 'user' })
  @IsString()
  @IsNotEmpty()
  module: string;

  @ApiPropertyOptional({ example: 'Permission to create users' })
  @IsString()
  @IsOptional()
  description?: string;
}

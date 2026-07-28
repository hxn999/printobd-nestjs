import { IsBoolean } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

// #31: activation/deactivation gets its own endpoint and its own audit line,
// instead of being one field among others on the general PATCH.
export class UpdateUserStatusDto {
  @ApiProperty({ example: false })
  @IsBoolean()
  isActive: boolean;
}

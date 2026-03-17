import { IsNotEmpty, IsString } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreateVarsityDto {
  @ApiProperty({ description: 'Name of the university' })
  @IsNotEmpty()
  @IsString()
  name: string;
}

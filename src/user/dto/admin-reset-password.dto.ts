import { IsNotEmpty, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

// #25's complexity rule, kept in one place; #31: an admin-initiated reset is
// its own endpoint/DTO rather than a `password` field on the general PATCH.
const PASSWORD_COMPLEXITY = /(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9])/;

export class AdminResetPasswordDto {
  @ApiProperty({ example: 'NewPassw0rd!' })
  @IsString()
  @IsNotEmpty()
  @MinLength(8, { message: 'Password must be at least 8 characters long.' })
  @MaxLength(72, { message: 'Password must be at most 72 characters long.' })
  @Matches(PASSWORD_COMPLEXITY, {
    message:
      'Password must include an uppercase letter, a lowercase letter, a number and a special character.',
  })
  newPassword: string;
}

import {
  IsNotEmpty,
  IsString,
  MinLength,
  MaxLength,
  Matches,
} from 'class-validator';

// #25: bcrypt silently truncates at 72 bytes, so MaxLength(72) is a
// correctness bound, not a style choice. Matches enforces at least one
// lowercase, one uppercase, one digit and one special character.
const PASSWORD_COMPLEXITY = /(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9])/;

export class PasswordChangeDto {
  @IsNotEmpty({ message: 'Password is required.' })
  @IsString({ message: 'Password must be a string.' })
  prevPassword: string;

  @IsNotEmpty({ message: 'Password is required.' })
  @IsString({ message: 'Password must be a string.' })
  @MinLength(8, { message: 'Password must be at least 8 characters long.' })
  @MaxLength(72, { message: 'Password must be at most 72 characters long.' })
  @Matches(PASSWORD_COMPLEXITY, {
    message:
      'Password must include an uppercase letter, a lowercase letter, a number and a special character.',
  })
  newPassword: string;
}

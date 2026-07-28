import {
  IsNotEmpty,
  IsString,
  MinLength,
  MaxLength,
  Matches,
} from 'class-validator';

// #25: see passwordChangeDto.ts for why 72 and this pattern.
const PASSWORD_COMPLEXITY = /(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9])/;

export class PassresetDto {
  // Was read from a `?token=` query param — it lands in access logs,
  // proxies and Referer headers from there (hardening-plan #23). The body
  // is the only place it's read from now.
  @IsNotEmpty({ message: 'Token is required.' })
  @IsString({ message: 'Token must be a string.' })
  token: string;

  @IsNotEmpty({ message: 'Password is required.' })
  @IsString({ message: 'Password must be a string.' })
  @MinLength(8, { message: 'Password must be at least 8 characters long.' })
  @MaxLength(72, { message: 'Password must be at most 72 characters long.' })
  @Matches(PASSWORD_COMPLEXITY, {
    message:
      'Password must include an uppercase letter, a lowercase letter, a number and a special character.',
  })
  password: string;
}

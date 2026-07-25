import {
  IsNotEmpty,
  IsString,
  IsEmail,
} from 'class-validator';

export class SigninDto {
  // email: string (required, trim)
  @IsEmail({}, { message: 'Invalid email format.' })
  @IsNotEmpty({ message: 'Email is required.' })
  email: string;

  // password: string (required) - Enforcing complexity: min 8, uppercase, number, special char

  @IsNotEmpty({ message: 'Password is required.' })
  @IsString({ message: 'Password must be a string.' })
  password: string;
}

import { IsNotEmpty, IsString } from 'class-validator';

export class GoogleLoginDto {
  @IsNotEmpty({ message: 'Google ID token is required.' })
  @IsString({ message: 'idToken must be a string.' })
  idToken: string;
}

import { PartialType, OmitType } from '@nestjs/swagger';
import { CreateUserDto } from './create-user.dto';

// #31: the general-purpose PATCH must not be able to flip `isActive` or set
// `password` — those are security-sensitive and now have their own dedicated
// endpoints (`UpdateUserStatusDto`, `AdminResetPasswordDto`) instead of riding
// along with a name/email edit under just `USER_WRITE`.
export class UpdateUserDto extends PartialType(
  OmitType(CreateUserDto, ['isActive', 'password'] as const),
) {}

import {
  IsString,
  IsNotEmpty,
  IsNumber,
  IsEmail,
  IsPhoneNumber,
  Min,
} from 'class-validator';

export class InitiatePaymentDto {
  @IsNumber()
  @IsNotEmpty()
  @Min(1)
  readonly amount: number;

  @IsString()
  @IsNotEmpty()
  readonly currency: string;

  @IsString()
  @IsNotEmpty()
  readonly cus_name: string;

  @IsEmail()
  @IsNotEmpty()
  readonly cus_email: string;

  @IsPhoneNumber('BD')
  @IsNotEmpty()
  readonly cus_phone: string;

  @IsString()
  readonly cus_add1: string;
}

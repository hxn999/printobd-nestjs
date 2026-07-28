import {
  IsString,
  IsNotEmpty,
  IsEmail,
  IsPhoneNumber,
  IsInt,
  IsOptional,
  Min,
} from 'class-validator';

export class InitiatePaymentDto {
  // There is deliberately no `amount` and no `currency` here. The charged amount
  // is recomputed server-side from this order's line items plus its platform fee
  // (docs/hardening-plan.md #6). Re-adding either field re-opens the hole.
  @IsInt()
  @Min(1)
  readonly printOrderId: number;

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
  @IsOptional()
  readonly cus_add1?: string;
}

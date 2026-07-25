import { PartialType } from '@nestjs/swagger';
import { CreatePrintingPointDto } from './create-printing-point.dto';

export class UpdatePrintingPointDto extends PartialType(
  CreatePrintingPointDto,
) {}

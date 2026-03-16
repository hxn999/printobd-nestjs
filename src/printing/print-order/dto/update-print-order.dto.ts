import { PartialType } from '@nestjs/swagger';
import { CreatePrintOrderDto } from './create-print-order.dto';

export class UpdatePrintOrderDto extends PartialType(CreatePrintOrderDto) {}

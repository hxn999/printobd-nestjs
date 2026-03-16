import { PartialType } from '@nestjs/swagger';
import { CreateVarsityDto } from './create-varsity.dto';

export class UpdateVarsityDto extends PartialType(CreateVarsityDto) {}

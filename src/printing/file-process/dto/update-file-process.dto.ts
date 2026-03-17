import { PartialType } from '@nestjs/swagger';
import { CreateFileProcessDto } from './create-file-process.dto';

export class UpdateFileProcessDto extends PartialType(CreateFileProcessDto) {}

import { Injectable } from '@nestjs/common';
import { CreatePrintingPointDto } from './dto/create-printing-point.dto';
import { UpdatePrintingPointDto } from './dto/update-printing-point.dto';

@Injectable()
export class PrintingPointService {
  create(createPrintingPointDto: CreatePrintingPointDto) {
    return 'This action adds a new printingPoint';
  }

  findAll() {
    return `This action returns all printingPoint`;
  }

  findOne(id: number) {
    return `This action returns a #${id} printingPoint`;
  }

  update(id: number, updatePrintingPointDto: UpdatePrintingPointDto) {
    return `This action updates a #${id} printingPoint`;
  }

  remove(id: number) {
    return `This action removes a #${id} printingPoint`;
  }
}

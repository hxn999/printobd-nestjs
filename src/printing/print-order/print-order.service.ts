import { Injectable } from '@nestjs/common';
import { CreatePrintOrderDto } from './dto/create-print-order.dto';
import { UpdatePrintOrderDto } from './dto/update-print-order.dto';

@Injectable()
export class PrintOrderService {
  create(createPrintOrderDto: CreatePrintOrderDto) {
    return 'This action adds a new printOrder';
  }

  findAll() {
    return `This action returns all printOrder`;
  }

  findOne(id: number) {
    return `This action returns a #${id} printOrder`;
  }

  update(id: number, updatePrintOrderDto: UpdatePrintOrderDto) {
    return `This action updates a #${id} printOrder`;
  }

  remove(id: number) {
    return `This action removes a #${id} printOrder`;
  }
}

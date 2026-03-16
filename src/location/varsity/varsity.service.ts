import { Injectable } from '@nestjs/common';
import { CreateVarsityDto } from './dto/create-varsity.dto';
import { UpdateVarsityDto } from './dto/update-varsity.dto';

@Injectable()
export class VarsityService {
  create(createVarsityDto: CreateVarsityDto) {
    return 'This action adds a new varsity';
  }

  findAll() {
    return `This action returns all varsity`;
  }

  findOne(id: number) {
    return `This action returns a #${id} varsity`;
  }

  update(id: number, updateVarsityDto: UpdateVarsityDto) {
    return `This action updates a #${id} varsity`;
  }

  remove(id: number) {
    return `This action removes a #${id} varsity`;
  }
}

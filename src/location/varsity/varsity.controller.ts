import { Controller, Get, Post, Body, Patch, Param, Delete } from '@nestjs/common';
import { VarsityService } from './varsity.service';
import { CreateVarsityDto } from './dto/create-varsity.dto';
import { UpdateVarsityDto } from './dto/update-varsity.dto';

@Controller('varsity')
export class VarsityController {
  constructor(private readonly varsityService: VarsityService) {}

  @Post()
  create(@Body() createVarsityDto: CreateVarsityDto) {
    return this.varsityService.create(createVarsityDto);
  }

  @Get()
  findAll() {
    return this.varsityService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.varsityService.findOne(+id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() updateVarsityDto: UpdateVarsityDto) {
    return this.varsityService.update(+id, updateVarsityDto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.varsityService.remove(+id);
  }
}

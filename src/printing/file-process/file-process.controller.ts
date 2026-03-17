import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Delete,
  UploadedFile,
  UseInterceptors,
  Query,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { FileProcessService } from './file-process.service';

@Controller('file-process')
export class FileProcessController {
  constructor(private readonly fileProcessService: FileProcessService) {}

  @Post()
  @UseInterceptors(FileInterceptor('file'))
  create(@UploadedFile() file: Express.Multer.File, @Query('anonId') anonId?: string) {
    return this.fileProcessService.create(file, anonId);
  }

  @Get()
  findAll() {
    return this.fileProcessService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.fileProcessService.findOne(+id);
  }

  @Patch(':id')
  update(@Param('id') id: string) {
    return this.fileProcessService.update(+id, {});
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.fileProcessService.remove(+id);
  }





  // @Post('/test')
  // test(@Query('name') name: string, @Query('a') a: number, @Query('b') b: number) {
  //   return this.fileProcessService.test(name, a, b);
  // }
}
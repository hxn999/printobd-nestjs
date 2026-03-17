import { Type } from 'class-transformer';
import {
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

export enum PrintSides {
  SINGLE_SIDED = 'SINGLE_SIDED',
  DOUBLE_SIDED = 'DOUBLE_SIDED',
}

export enum PrintColor {
  B_W = 'B_W',
  COLOR = 'COLOR',
}

export enum PrintPages {
  ALL = 'ALL',
  CUSTOM = 'CUSTOM',
}

export class CreatePrintDto {
  @IsInt()
  @Min(1)
  fileProcessId: number;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsInt()
  @Min(1)
  @IsOptional()
  copies?: number = 1;

  @IsEnum(PrintSides)
  @IsOptional()
  sides?: PrintSides = PrintSides.SINGLE_SIDED;

  @IsEnum(PrintColor)
  @IsOptional()
  printColor?: PrintColor = PrintColor.B_W;

  @IsEnum(PrintPages)
  @IsOptional()
  printPages?: PrintPages = PrintPages.ALL;

  @IsString()
  @IsOptional()
  pageRange?: string;

  @IsNumber()
  @IsOptional()
  pagesPerSlide?: number = 1;
}

export class CreatePrintOrderDto {
  @IsInt()
  @IsOptional()
  userId?: number;

  @IsString()
  @IsOptional()
  anonId?: string;

  @IsInt()
  @Min(1)
  printerId: number;

  @IsString()
  @IsNotEmpty()
  name: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreatePrintDto)
  prints: CreatePrintDto[];
}

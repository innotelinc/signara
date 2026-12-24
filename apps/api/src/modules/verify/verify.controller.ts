import { Body, Controller, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import { Public } from '../../common/decorators';
import { VerifyService } from './verify.service';

class VerifyHashDto {
  /** SHA-256 of the sealed signed document or audit certificate, hex. */
  @IsString() hash!: string;
}

@ApiTags('verify')
@Controller('verify')
export class VerifyController {
  constructor(private readonly verify: VerifyService) {}

  @Public()
  @Post()
  @ApiOperation({
    summary: 'Check whether a sealed document or certificate hash was produced by this deployment',
  })
  verifyHash(@Body() dto: VerifyHashDto) {
    return this.verify.verifyHash(dto.hash);
  }
}

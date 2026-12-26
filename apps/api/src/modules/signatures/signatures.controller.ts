import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { SigningMode, SignerRole, SignatureType } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDate,
  IsEnum,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Min,
  ValidateNested,
} from 'class-validator';
import { SignaturesService } from './signatures.service';
import { CurrentUser, Permissions, Public, TenantRequired } from '../../common/decorators';
import { AuthenticatedUser } from '../../common/types';
import { ACCESS_CODE_MAX_LENGTH, ACCESS_CODE_MIN_LENGTH } from './signer-verification';

class SignerDto {
  @IsString() email!: string;
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsEnum(SignerRole) role?: SignerRole;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) orderIndex?: number;
  /** A code the sender hands the signer another way before they can sign. */
  @IsOptional()
  @IsString()
  @Length(ACCESS_CODE_MIN_LENGTH, ACCESS_CODE_MAX_LENGTH)
  accessCode?: string;
  /** Email the signer a one-time code when they open the signing link. */
  @IsOptional() @IsBoolean() requireEmailCode?: boolean;
}

class WorkflowRuleDto {
  @Type(() => Number) @IsInt() @Min(0) orderIndex!: number;
  @IsObject() condition!: Record<string, unknown>;
  @IsEnum(['APPROVE', 'ROUTE', 'REQUIRE', 'NOTIFY']) action!:
    'APPROVE' | 'ROUTE' | 'REQUIRE' | 'NOTIFY';
  @IsOptional() @IsString() targetSignerId?: string;
}

class CreateRequestDto {
  @IsString() documentId!: string;
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsString() message?: string;
  @IsOptional() @Type(() => Date) @IsDate() deadline?: Date;
  @IsOptional() @IsEnum(SigningMode) mode?: SigningMode;
  @IsOptional() @IsBoolean() sendInvites?: boolean;
  @IsArray() @ValidateNested({ each: true }) @Type(() => SignerDto) signers!: SignerDto[];
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => WorkflowRuleDto)
  workflowRules?: WorkflowRuleDto[];
}

class SelfSignDto {
  /** The document the caller wants to sign themselves. */
  @IsString() documentId!: string;
  /**
   * The template whose placed fields the caller fills while signing. Optional
   * only because a document can already carry a template link; without either,
   * the signing room opens on a blank page.
   */
  @IsOptional() @IsString() templateId?: string;
}

class FieldValueDto {
  /** Id of a `requestedFields` entry this value answers. */
  @IsString() id!: string;
  /**
   * The value the signer supplied. Deliberately JSON rather than a string: a
   * checkbox is a boolean and a dropdown keeps its option, so the evidence says
   * what was answered rather than a flattened rendering of it.
   */
  @IsOptional() value?: unknown;
}

class SignDto {
  @IsOptional() @IsEnum(SignatureType) type?: SignatureType;
  @IsOptional() @IsString() certificateSerial?: string;
  @IsOptional() @IsString() signedHash?: string;
  @IsOptional() @IsString() cryptoAlgorithm?: string;
  @IsOptional() @IsString() signatureData?: string;
  /** Certificate to bind the signature to (certificate-backed signing). */
  @IsOptional() @IsString() certificateId?: string;
  /** Cryptographic signature value (base64) produced by the key holder. */
  @IsOptional() @IsString() signatureValue?: string;
  /** ESIGN/UETA consent to use electronic records and signatures. */
  @IsOptional() @IsBoolean() consent?: boolean;
  @IsOptional() @IsString() consentVersion?: string;
  /** Values for the placed fields this signer must fill. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FieldValueDto)
  fields?: FieldValueDto[];
}

class CorrectSignerDto {
  @IsOptional() @IsString() email?: string;
  @IsOptional() @IsString() name?: string;
}

class CopyRequestDto {
  @IsOptional() @IsBoolean() sendInvites?: boolean;
  @IsOptional() @Type(() => Date) @IsDate() deadline?: Date;
}

class VerifyCodeDto {
  @IsString() code!: string;
}

@ApiTags('signatures')
@Controller('signatures')
export class SignaturesController {
  constructor(private readonly signatures: SignaturesService) {}

  // -------------------------------------------------- tenant endpoints -----
  @Post('requests')
  @TenantRequired()
  @Permissions('signing.send')
  @ApiOperation({ summary: 'Create a signing request (sequential or parallel)' })
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateRequestDto) {
    return this.signatures.createRequest(user, dto);
  }

  @Get('requests')
  @TenantRequired()
  @Permissions('signing.read')
  @ApiOperation({ summary: 'List signing requests' })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.signatures.listRequests(user, {
      status: status as never,
      limit: limit ? Number(limit) : undefined,
      offset: offset ? Number(offset) : undefined,
    });
  }

  @Get('requests/:id')
  @TenantRequired()
  @Permissions('signing.read')
  @ApiOperation({ summary: 'Get a signing request with events and signatures' })
  get(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.signatures.getRequest(user, id);
  }

  @Delete('requests/:id')
  @TenantRequired()
  @Permissions('signing.delete')
  @ApiOperation({ summary: 'Delete a completed signing request whose document is soft-deleted' })
  remove(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.signatures.deleteRequest(user, id);
  }

  @Post('requests/:id/cancel')
  @TenantRequired()
  @Permissions('signing.cancel')
  @ApiOperation({ summary: 'Cancel a signing request' })
  cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body('reason') reason?: string,
  ) {
    return this.signatures.cancel(user, id, reason);
  }

  @Post('requests/:id/remind')
  @TenantRequired()
  @Permissions('signing.remind')
  @ApiOperation({ summary: 'Send reminders to pending signers (max once per 24h)' })
  remind(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body('signerId') signerId?: string,
  ) {
    return this.signatures.remind(user, id, signerId);
  }

  @Get('requests/:id/evidence')
  @TenantRequired()
  @Permissions('audit.read')
  @ApiOperation({ summary: 'Generate the signature evidence report' })
  evidence(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.signatures.evidenceReport(user, id);
  }

  @Patch('requests/:id/signers/:signerId')
  @TenantRequired()
  @Permissions('signing.send')
  @ApiOperation({ summary: 'Correct a signer name or email on an active request' })
  correctSigner(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Param('signerId') signerId: string,
    @Body() dto: CorrectSignerDto,
  ) {
    return this.signatures.correctSigner(user, id, signerId, dto);
  }

  @Post('requests/:id/copy')
  @TenantRequired()
  @Permissions('signing.send')
  @ApiOperation({
    summary: 'Copy a request into a fresh one with new signing links and cleared field values',
  })
  copy(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: CopyRequestDto,
  ) {
    return this.signatures.copyRequest(user, id, dto);
  }

  @Post('requests/:id/finalize')
  @HttpCode(HttpStatus.OK)
  @TenantRequired()
  @Permissions('signing.send')
  @ApiOperation({ summary: 'Seal a completed request signed copy and audit certificate' })
  finalize(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.signatures.finalize(user, id);
  }

  @Get('requests/:id/download')
  @TenantRequired()
  @Permissions('signing.read')
  @ApiOperation({ summary: 'Download the sealed signed copy or audit certificate' })
  download(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Query('artifact') artifact?: string,
  ) {
    return this.signatures.downloadArtifact(
      user,
      id,
      artifact === 'certificate' ? 'certificate' : 'signed',
    );
  }

  @Post('requests/:id/in-person-session')
  @TenantRequired()
  @Permissions('signing.send')
  @ApiOperation({
    summary:
      'Hand the signing session to a signer who is present, for signing on this device (no email)',
  })
  inPersonSession(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body('signerId') signerId?: string,
  ) {
    return this.signatures.inPersonSession(user, id, signerId);
  }

  @Post('self-sign')
  @TenantRequired()
  @Permissions('signing.send')
  @ApiOperation({
    summary: 'Create a request the caller signs themselves, and return the signing link',
  })
  selfSign(@CurrentUser() user: AuthenticatedUser, @Body() dto: SelfSignDto) {
    return this.signatures.selfSign(user, dto.documentId, dto.templateId);
  }

  // -------------------------------------------------- public token links ----
  @Public()
  @Get('public/:token')
  @ApiOperation({ summary: 'Public signing session (unguessable per-signer token)' })
  session(@Param('token') token: string, @Req() req: Request) {
    return this.signatures.publicSession(token, this.ctx(req));
  }

  @Public()
  @Post('public/:token/sign')
  @ApiOperation({ summary: 'Record a signature from the public session' })
  sign(@Param('token') token: string, @Body() dto: SignDto, @Req() req: Request) {
    return this.signatures.sign(token, dto, this.ctx(req));
  }

  @Public()
  @Post('public/:token/decline')
  @ApiOperation({ summary: 'Decline to sign' })
  decline(
    @Param('token') token: string,
    @Body('reason') reason: string | undefined,
    @Req() req: Request,
  ) {
    return this.signatures.decline(token, reason, this.ctx(req));
  }

  @Public()
  @Get('public/:token/events')
  @ApiOperation({ summary: 'Event history visible to the signer' })
  events(@Param('token') token: string) {
    return this.signatures.publicEvents(token);
  }

  @Public()
  @Post('public/:token/verification/email-code')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Email a signer a one-time verification code' })
  requestEmailCode(@Param('token') token: string) {
    return this.signatures.requestEmailCode(token);
  }

  @Public()
  @Post('public/:token/verification/email-code/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify the emailed one-time code' })
  verifyEmailCode(@Param('token') token: string, @Body() dto: VerifyCodeDto, @Req() req: Request) {
    return this.signatures.verifyEmailCode(token, dto.code, this.ctx(req));
  }

  @Public()
  @Post('public/:token/verification/access-code/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify the access code a sender handed over' })
  verifyAccessCode(@Param('token') token: string, @Body() dto: VerifyCodeDto, @Req() req: Request) {
    return this.signatures.verifyAccessCode(token, dto.code, this.ctx(req));
  }

  private ctx(req: Request) {
    return {
      ipAddress: String(req.ip ?? 'unknown'),
      userAgent: String(req.headers['user-agent'] ?? ''),
    };
  }
}

import { Module } from '@nestjs/common';
import { CertificatesModule } from '../certificates/certificates.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { BrandingModule } from '../branding/branding.module';
import { MailerModule } from '../mailer/mailer.module';
import { SignaturesController } from './signatures.controller';
import { SignaturesService } from './signatures.service';
import { DocumentSealService } from './seal.service';

@Module({
  imports: [CertificatesModule, WebhooksModule, BrandingModule, MailerModule],
  controllers: [SignaturesController],
  providers: [SignaturesService, DocumentSealService],
  exports: [SignaturesService],
})
export class SignaturesModule {}

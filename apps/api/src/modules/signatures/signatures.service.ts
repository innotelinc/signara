import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AuditOutcome,
  DocumentStatus,
  FieldType,
  Prisma,
  SignatureEventType,
  SigningMode,
  SignerRole,
  SignerStatus,
  SignatureType,
  TemplateField,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MinioService } from '../../storage/minio.service';
import { CertificatesService, CertificateEvidence } from '../certificates/certificates.service';
import { unsignedAssurance } from '../certificates/identity-assurance';
import { WebhooksService, WebhookEvent } from '../webhooks/webhooks.service';
import { BrandingService } from '../branding/branding.service';
import { EmailService } from '../mailer/mailer.service';
import { AuthenticatedUser } from '../../common/types';
import { sha256Hex } from '../../common/crypto';
import {
  buildAuditIntegrity,
  computeEventRowHash,
  EvidenceEventRow,
  normalizeMetadataForChain,
} from './audit-chain';
import { DocumentSealService } from './seal.service';
import {
  ACCESS_CODE_LOCK_MS,
  ACCESS_CODE_MAX_ATTEMPTS,
  ACCESS_CODE_MAX_LENGTH,
  ACCESS_CODE_MIN_LENGTH,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_SECONDS,
  EMAIL_CODE_TTL_MS,
  addSatisfiedMethod,
  checkAccessCode,
  checkEmailCode,
  emailCodeResendSeconds,
  generateEmailCode,
  hashAccessCodeAsync,
  hashEmailCode,
  isVerificationComplete,
  normalizeCode,
  requiredSignerChecks,
  satisfiedMethods,
} from './signer-verification';

/** A placed field's value, as submitted by the signer filling it. */
export interface FieldValueInput {
  id: string;
  value?: unknown;
}

export interface CreateRequestInput {
  documentId: string;
  /**
   * Use this template's placements instead of the document's own. The document
   * is relinked to it, so the two agree afterwards and a later send from the
   * same document collects the same fields.
   */
  templateId?: string;
  title?: string;
  message?: string;
  deadline?: Date;
  mode?: SigningMode;
  signers: Array<{
    email: string;
    name?: string;
    role?: SignerRole;
    orderIndex?: number;
    /** A code the sender hands the signer another way before they can sign. */
    accessCode?: string;
    /** Email the signer a one-time code when they open the signing link. */
    requireEmailCode?: boolean;
  }>;
  workflowRules?: Array<{
    orderIndex: number;
    condition: Record<string, unknown>;
    action: 'APPROVE' | 'ROUTE' | 'REQUIRE' | 'NOTIFY';
    targetSignerId?: string;
  }>;
  sendInvites?: boolean;
}

interface ClientContext {
  ipAddress?: string;
  userAgent?: string;
  [key: string]: unknown;
}

/**
 * Fixed public token behind the landing page's "Try a demo signing room"
 * link (/sign/demo). The first request provisions an idempotent demo
 * session (its own org + document + signer) so the room works for anyone,
 * logged in or not, without a tenant or an account. Once the demo is
 * signed/expired the next visit resets it with a fresh document.
 */
const DEMO_TOKEN = 'demo';
const DEMO_ORG_SLUG = 'signara-demo';
const DEMO_DOC_TITLE = 'Signara Demo Agreement';
const DEMO_SIGNER_EMAIL = 'demo@signara.local';

/**
 * Maps an audited signature event to the webhook a subscriber receives.
 * Events with no external meaning (VOIDED, DOWNLOADED, EMAIL_FAILED, …) are
 * deliberately unmapped rather than folded into a near-miss event.
 */
function webhookEventFor(
  type: SignatureEventType,
  metadata: Record<string, unknown>,
): WebhookEvent | null {
  switch (type) {
    case SignatureEventType.CREATED:
      return 'request.created';
    case SignatureEventType.VIEWED:
      return 'request.viewed';
    // Completing a request is recorded as a second SIGNED event carrying
    // `completed: true`; it gets its own event instead of duplicating the
    // per-signer signature that was recorded just before it.
    case SignatureEventType.SIGNED:
      return metadata.completed === true ? 'request.completed' : 'request.signed';
    case SignatureEventType.DECLINED:
      return 'request.declined';
    case SignatureEventType.CANCELLED: // us-english-ignore: wire status value
      return 'request.cancelled'; // us-english-ignore: wire status value
    case SignatureEventType.EXPIRED:
      return 'request.expired';
    case SignatureEventType.REMINDED:
      return 'request.reminded';
    default:
      return null;
  }
}

@Injectable()
export class SignaturesService {
  private readonly logger = new Logger('SignaturesService');

  constructor(
    private readonly prisma: PrismaService,
    private readonly minio: MinioService,
    private readonly certificates: CertificatesService,
    private readonly config: ConfigService,
    @InjectQueue('signing') private readonly signingQueue: Queue,
    private readonly webhooks: WebhooksService,
    private readonly branding: BrandingService,
    private readonly mailer: EmailService,
    private readonly seals: DocumentSealService,
  ) {}

  // ------------------------------------------------------------ create ----
  async createRequest(user: AuthenticatedUser, input: CreateRequestInput) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');

    const document = await this.prisma.document.findFirst({
      where: { id: input.documentId, organizationId: orgId, deletedAt: null },
    });
    if (!document) throw new NotFoundException('Document not found');
    if (document.status === 'COMPLETED')
      throw new ConflictException('Document is already completed');

    if (!input.signers.length) throw new BadRequestException('At least one signer is required');
    if (input.signers.length > 50)
      throw new BadRequestException('A signing request supports at most 50 signers');
    const orderedSigners = input.signers
      .map((signer, index) => ({ ...signer, orderIndex: signer.orderIndex ?? index }))
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const emails = new Set(orderedSigners.map((s) => s.email.toLowerCase().trim()));
    if (emails.size !== orderedSigners.length)
      throw new BadRequestException('Duplicate signer emails are not allowed');
    if (new Set(orderedSigners.map((s) => s.orderIndex)).size !== orderedSigners.length) {
      throw new BadRequestException('Signer orderIndex values must be unique');
    }
    for (const signer of orderedSigners) {
      if (signer.accessCode !== undefined) {
        const normalized = normalizeCode(signer.accessCode);
        if (
          normalized.length < ACCESS_CODE_MIN_LENGTH ||
          normalized.length > ACCESS_CODE_MAX_LENGTH
        ) {
          throw new BadRequestException(
            `Access codes must be ${ACCESS_CODE_MIN_LENGTH}-${ACCESS_CODE_MAX_LENGTH} characters`,
          );
        }
      }
    }

    // A new request creates its own signers, so arbitrary persisted signer IDs
    // cannot be valid workflow targets at this point.
    if (input.workflowRules?.some((rule) => rule.targetSignerId)) {
      throw new BadRequestException(
        'workflowRules.targetSignerId cannot be set while creating a new signing request',
      );
    }

    // Sequential mode: only the first (or next) signer may act at a time.
    const mode = input.mode ?? SigningMode.SEQUENTIAL;

    // The caller may name a template (the self-sign flow does, so a document that
    // was never linked to one still collects placed fields); otherwise the
    // document's own link is the source.
    const templateId = input.templateId ?? document.templateId;

    // Resolve the template placements *before* the request exists, so a template
    // that points a field at a signer the request does not have fails here with a
    // reason, rather than sending an envelope that silently omits a field the
    // sender believed was on it.
    const placements = await this.loadTemplatePlacements(templateId, orderedSigners.length);

    // Access codes are hashed with async scrypt so a request with many checked
    // signers does not block the event loop. Carbon-copy recipients never sign,
    // so identity checks do not apply to them.
    const signerCreates = await Promise.all(
      orderedSigners.map(async (s, index) => {
        const role = s.role ?? SignerRole.SIGNER;
        const needsCheck = role !== SignerRole.CC && Boolean(s.accessCode || s.requireEmailCode);
        return {
          email: s.email.toLowerCase().trim(),
          name: s.name,
          role,
          orderIndex: s.orderIndex ?? index,
          status:
            mode === SigningMode.SEQUENTIAL && index > 0
              ? SignerStatus.PENDING
              : SignerStatus.INVITED,
          token: this.generateToken(),
          check: needsCheck
            ? {
                create: {
                  accessCodeHash: s.accessCode ? await hashAccessCodeAsync(s.accessCode) : null,
                  requireEmailCode: Boolean(s.requireEmailCode),
                },
              }
            : undefined,
        };
      }),
    );

    const request = await this.prisma.signingRequest.create({
      data: {
        organizationId: orgId,
        documentId: document.id,
        title: input.title ?? document.title,
        message: input.message,
        deadline: input.deadline,
        mode,
        status: DocumentStatus.AWAITING_SIGNATURE,
        createdById: user.id,
        signers: { create: signerCreates },
        workflowRules: input.workflowRules?.length
          ? {
              create: input.workflowRules.map((r) => ({
                orderIndex: r.orderIndex,
                condition: r.condition as object,
                action: r.action,
                targetSignerId: r.targetSignerId,
              })),
            }
          : undefined,
      },
      include: { signers: true, document: true },
    });

    await this.prisma.document.update({
      where: { id: document.id },
      data: {
        status: DocumentStatus.AWAITING_SIGNATURE,
        // Only when the caller named one — an untouched link is not rewritten.
        ...(input.templateId ? { templateId: input.templateId } : {}),
      },
    });
    if (placements.length) {
      await this.prisma.requestField.createMany({
        data: this.placementsForRequest(request.id, placements, request.signers),
      });
    }
    await this.recordEvent(request.id, SignatureEventType.CREATED, null, {
      createdBy: user.email,
      ...(placements.length ? { fieldsPlaced: placements.length } : {}),
    });

    const signingTrackers = request.signers.filter((s) => s.status === SignerStatus.INVITED);
    if (input.sendInvites !== false) {
      await this.enqueueInvites(
        request.id,
        signingTrackers.map((s) => s.id),
      );
      // Distinct from `request.created`: a request can be created without
      // invites (draft), and only now has it actually gone out to signers.
      await this.emitWebhookForRequest('request.sent', request.id, {
        signerIds: signingTrackers.map((s) => s.id),
      });
    }

    return this.prisma.signingRequest.findUniqueOrThrow({
      where: { id: request.id },
      include: { signers: { orderBy: { orderIndex: 'asc' } }, document: true },
    });
  }

  // -------------------------------------------------------------- reads ----
  async listRequests(
    user: AuthenticatedUser,
    query: { status?: DocumentStatus; limit?: number; offset?: number },
  ) {
    const orgId = user.org?.id!;
    const where = {
      organizationId: orgId,
      ...(query.status ? { status: query.status } : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.signingRequest.count({ where }),
      this.prisma.signingRequest.findMany({
        where,
        include: {
          document: { select: { id: true, title: true, fileName: true } },
          signers: {
            select: {
              id: true,
              email: true,
              name: true,
              role: true,
              status: true,
              orderIndex: true,
            },
          },
        },
        orderBy: { updatedAt: 'desc' },
        skip: query.offset ?? 0,
        take: Math.min(query.limit ?? 25, 100),
      }),
    ]);
    return { total, items };
  }

  async getRequest(user: AuthenticatedUser, id: string) {
    const orgId = user.org?.id!;
    const request = await this.prisma.signingRequest.findFirst({
      where: { id, organizationId: orgId },
      include: {
        document: { select: { id: true, title: true, fileName: true, fileKey: true } },
        signers: { orderBy: { orderIndex: 'asc' }, include: { check: true } },
        events: { orderBy: { createdAt: 'asc' } },
        signatures: true,
        fields: { orderBy: [{ pageNumber: 'asc' }, { createdAt: 'asc' }] },
        workflowRules: { orderBy: { orderIndex: 'asc' } },
      },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    const { signers, events, ...rest } = request;
    return {
      ...rest,
      events,
      auditIntegrity: this.auditIntegrity(events, request),
      // Never hand the stored check hashes to a caller; the sender only needs
      // to know which checks are required and whether the signer passed them.
      signers: signers.map(({ check, ...signer }) => ({
        ...signer,
        verification: {
          accessCodeRequired: Boolean(check?.accessCodeHash),
          emailCodeRequired: Boolean(check?.requireEmailCode),
          verifiedAt: check?.verifiedAt ?? null,
          verifiedMethod: check?.verifiedMethod ?? null,
        },
      })),
    };
  }

  // -------------------------------------------------------- public flow ---
  /**
   * Public signing session accessed via unguessable per-signer token.
   * No authentication is required by design; the token IS the credential.
   * The response only contains what that signer may see.
   */
  async publicSession(token: string, ctx: ClientContext) {
    if (token === DEMO_TOKEN) {
      const current = await this.prisma.signer.findUnique({
        where: { token },
        include: { request: { select: { status: true } } },
      });
      const active =
        current &&
        ['AWAITING_SIGNATURE', 'IN_PROGRESS'].includes(current.request.status) &&
        current.status !== SignerStatus.DECLINED &&
        current.status !== SignerStatus.EXPIRED;
      if (!active) {
        await this.ensureDemoSession();
      }
    }

    const signer = await this.prisma.signer.findUnique({
      where: { token },
      include: {
        request: {
          include: {
            document: { select: { id: true, title: true, fileName: true, fileKey: true } },
          },
        },
        check: true,
      },
    });
    if (
      !signer ||
      !['AWAITING_SIGNATURE', 'IN_PROGRESS'].includes(signer.request.status) ||
      signer.status === SignerStatus.DECLINED ||
      signer.status === SignerStatus.EXPIRED
    ) {
      throw new NotFoundException('Signing session not found or no longer active');
    }
    if (signer.request.deadline && signer.request.deadline < new Date()) {
      await this.markRequestExpired(signer.requestId);
      throw new NotFoundException('Signing session has expired');
    }

    const requiredChecks = signer.role === SignerRole.CC ? [] : requiredSignerChecks(signer.check);
    if (signer.role !== SignerRole.CC && !isVerificationComplete(signer.check)) {
      // Do not hand over the document or advance the signer to VIEWED until the
      // sender's identity checks are passed: the point of a check is to gate
      // the document itself, not only the Sign button.
      return {
        requestId: signer.requestId,
        title: signer.request.title ?? signer.request.document.title,
        document: {
          id: signer.request.document.id,
          fileName: signer.request.document.fileName,
          downloadUrl: null,
        },
        signer: {
          id: signer.id,
          email: signer.email,
          name: signer.name,
          role: signer.role,
          status: signer.status,
          orderIndex: signer.orderIndex,
        },
        message: signer.request.message,
        deadline: signer.request.deadline,
        mode: signer.request.mode,
        allowsSigning: false,
        branding: await this.branding.forOrganization(signer.request.organizationId),
        authMethod:
          signer.role === SignerRole.SIGNER ? (signer.userId ? 'oidc' : 'email') : 'email',
        requestedFields: [],
        verification: {
          required: requiredChecks,
          satisfied: satisfiedMethods(signer.check?.verifiedMethod),
          verified: false,
          emailCode: {
            sentAt: signer.check?.emailCodeSentAt ?? null,
            expiresAt: signer.check?.emailCodeExpiresAt ?? null,
            resendAfterSeconds: emailCodeResendSeconds(signer.check?.emailCodeSentAt ?? null),
          },
        },
      };
    }

    const canSignNow =
      (signer.status === SignerStatus.PENDING ||
        signer.status === SignerStatus.INVITED ||
        signer.status === SignerStatus.VIEWED) &&
      (await this.canSignerAct(signer));
    if (signer.status === SignerStatus.PENDING && canSignNow) {
      await this.prisma.signer.update({
        where: { id: signer.id },
        data: { status: SignerStatus.INVITED },
      });
      signer.status = SignerStatus.INVITED;
    }
    if (signer.status === SignerStatus.INVITED && canSignNow) {
      await this.prisma.signer.update({
        where: { id: signer.id },
        data: { status: SignerStatus.VIEWED, viewedAt: new Date() },
      });
      await this.recordEvent(signer.requestId, SignatureEventType.VIEWED, signer.id, ctx);
      signer.status = SignerStatus.VIEWED;
    }

    const downloadUrl = await this.minio.getPresignedUrl(signer.request.document.fileKey, 3600);
    return {
      requestId: signer.requestId,
      title: signer.request.title ?? signer.request.document.title,
      document: {
        id: signer.request.document.id,
        fileName: signer.request.document.fileName,
        downloadUrl,
      },
      signer: {
        id: signer.id,
        email: signer.email,
        name: signer.name,
        role: signer.role,
        status: signer.status,
        orderIndex: signer.orderIndex,
      },
      message: signer.request.message,
      deadline: signer.request.deadline,
      mode: signer.request.mode,
      allowsSigning: canSignNow,
      // The organization's own identity, so the signing page a signer lands on
      // is the tenant's, not the platform's (issue #87). Falls back to the
      // platform identity when the organization has set no branding.
      branding: await this.branding.forOrganization(signer.request.organizationId),

      authMethod: signer.role === SignerRole.SIGNER ? (signer.userId ? 'oidc' : 'email') : 'email',
      verification: {
        required: requiredChecks,
        satisfied:
          signer.role === SignerRole.CC ? [] : satisfiedMethods(signer.check?.verifiedMethod),
        verified: true,
        emailCode: { sentAt: null, expiresAt: null, resendAfterSeconds: 0 },
      },
      // Only the fields *this* signer must fill. A placement belongs to one
      // signer (TemplateField.assigneeOrder), and showing another signer's
      // fields here would invite them to fill evidence that is not theirs.
      requestedFields: await this.requestFieldsForSigner(signer.requestId, signer.id),
    };
  }

  /** Records the signature and advances the workflow. */
  async sign(
    token: string,
    input: {
      type?: SignatureType;
      certificateSerial?: string;
      signedHash?: string;
      cryptoAlgorithm?: string;
      signatureData?: string;
      certificateId?: string;
      signatureValue?: string;
      /**
       * Whether the signer agreed to use electronic records and signatures.
       * Recorded with the signature as the ESIGN/UETA consent evidence.
       */
      consent?: boolean;
      consentVersion?: string;
      /** Values for the placed fields this signer must fill. */
      fields?: FieldValueInput[];
    },
    ctx: ClientContext,
  ) {
    const signer = await this.prisma.signer.findUnique({
      where: { token },
      include: { request: true, check: true },
    });
    if (!signer) throw new NotFoundException('Signing session not found');
    if (!['AWAITING_SIGNATURE', 'IN_PROGRESS'].includes(signer.request.status)) {
      throw new ConflictException('This signing request is no longer active');
    }
    if (signer.request.deadline && signer.request.deadline < new Date()) {
      await this.markRequestExpired(signer.requestId);
      throw new ConflictException('This signing request has expired');
    }
    if (signer.role === SignerRole.CC)
      throw new BadRequestException('Carbon-copy recipients cannot sign');
    if (signer.status === SignerStatus.SIGNED) throw new ConflictException('Already signed');
    if (signer.status === SignerStatus.DECLINED)
      throw new ConflictException('Signing session was declined');
    if (!isVerificationComplete(signer.check)) {
      throw new ForbiddenException('Verify your identity before signing this document');
    }
    if (input.consent !== true) {
      throw new BadRequestException(
        'Confirm your consent to use electronic records and signatures before signing',
      );
    }
    if (
      (signer.status !== SignerStatus.INVITED && signer.status !== SignerStatus.VIEWED) ||
      !(await this.canSignerAct(signer))
    ) {
      throw new ConflictException('Not your turn — this request is in sequential order');
    }

    const document = await this.prisma.document.findUniqueOrThrow({
      where: { id: signer.request.documentId },
    });
    const contentHash = await this.computeContentHash(
      document.fileKey,
      signer.email,
      signer.requestId,
    );
    if (input.signedHash && input.signedHash !== contentHash) {
      throw new BadRequestException('signedHash does not match the current document contents');
    }
    const finalHash = input.signedHash ?? contentHash;

    // Validate the placed fields before any signing work, so a signer who left a
    // required field blank is told that rather than getting a certificate error.
    const fieldValues = await this.resolveFieldValues(signer.requestId, signer.id, input.fields);

    // Certificate-backed signing: bind the certificate to the signer identity,
    // produce/verify the cryptographic signature, and snapshot the assurance.
    let certificateEvidence: CertificateEvidence | undefined;
    if (input.type === SignatureType.CERTIFICATE || input.certificateId) {
      if (!input.certificateId) {
        throw new BadRequestException('certificateId is required for certificate signatures');
      }
      certificateEvidence = await this.certificates.signWithCertificate({
        organizationId: signer.request.organizationId,
        certificateId: input.certificateId,
        signerUserId: signer.userId,
        signerEmail: signer.email,
        contentHash: finalHash,
        providedSignature: input.signatureValue,
      });
    } else if (input.signatureValue) {
      throw new BadRequestException(
        'signatureValue requires certificateId (certificate-backed signing)',
      );
    }

    const signatureType = input.type ?? SignatureType.TYPED;
    const imageKey =
      signatureType === SignatureType.DRAWN
        ? await this.storeDrawnSignature(
            input.signatureData,
            signer.request.organizationId,
            signer.requestId,
          )
        : null;
    const consentVersion = (input.consentVersion ?? 'esign-v1').slice(0, 32);
    const consentedAt = new Date();

    let signature: {
      id: string;
      type: SignatureType;
      certificateSerial: string | null;
      certificateId: string | null;
    };
    try {
      signature = await this.prisma.signature.create({
        data: {
          requestId: signer.requestId,
          documentId: signer.request.documentId,
          signerId: signer.id,
          type: signatureType,
          imageKey,
          certificateId: certificateEvidence?.certificateId ?? null,
          certificateSerial: input.certificateSerial ?? certificateEvidence?.serialNumber ?? null,
          signedHash: finalHash,
          signatureValue: certificateEvidence?.signatureValue ?? null,
          signatureFormat: certificateEvidence?.signatureFormat ?? null,
          cryptoAlgorithm:
            input.cryptoAlgorithm ?? certificateEvidence?.cryptoAlgorithm ?? 'SHA-256',
          identityAssurance: certificateEvidence
            ? (certificateEvidence.identityAssurance as unknown as Prisma.InputJsonValue)
            : (unsignedAssurance(
                false,
                Boolean(signer.userId),
              ) as unknown as Prisma.InputJsonValue),
          ipAddress: ctx.ipAddress,
          userAgent: ctx.userAgent,
        },
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') {
        throw new ConflictException('Already signed');
      }
      throw error;
    }

    await this.captureFieldValues(fieldValues);

    await this.prisma.signer.update({
      where: { id: signer.id },
      data: {
        status: SignerStatus.SIGNED,
        signedAt: new Date(),
        authMethod: certificateEvidence ? 'certificate' : signer.authMethod,
        consentedAt,
        consentVersion,
      },
    });
    await this.recordEvent(signer.requestId, SignatureEventType.SIGNED, signer.id, {
      ...ctx,
      signatureId: signature.id,
      type: signature.type,
      ...(fieldValues.length ? { fieldsCaptured: fieldValues.length } : {}),
      consent: true,
      consentVersion,
      certificateSerial: signature.certificateSerial,
      certificateId: signature.certificateId,
      identityAssurance: certificateEvidence?.identityAssurance,
      // Carried from the handover so the trail says how this signature was
      // collected, not only that it was. See inPersonSession.
      ...(signer.authMethod === 'in_person' ? { inPerson: true } : {}),
    });

    await this.advanceWorkflow(signer.requestId, signer.request.mode);
    const finalRequest = await this.prisma.signingRequest.findUnique({
      where: { id: signer.requestId },
      select: { status: true, sealedPdfKey: true },
    });
    const completed = finalRequest?.status === DocumentStatus.COMPLETED;
    let signedCopyUrl: string | null = null;
    if (completed && finalRequest?.sealedPdfKey) {
      try {
        signedCopyUrl = await this.minio.getPresignedUrl(finalRequest.sealedPdfKey, 3600);
      } catch (error) {
        this.logger.warn(
          `could not presign the sealed copy for request ${signer.requestId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return {
      success: true,
      signatureId: signature.id,
      identityAssurance: certificateEvidence?.identityAssurance,
      completed,
      signedCopyUrl,
    };
  }

  async decline(token: string, reason?: string, ctx?: ClientContext) {
    const signer = await this.prisma.signer.findUnique({
      where: { token },
      include: { request: true, check: true },
    });
    if (!signer) throw new NotFoundException('Signing session not found');
    if (!['AWAITING_SIGNATURE', 'IN_PROGRESS'].includes(signer.request.status)) {
      throw new ConflictException('This signing request is no longer active');
    }
    if (signer.request.deadline && signer.request.deadline < new Date()) {
      await this.markRequestExpired(signer.requestId);
      throw new ConflictException('This signing request has expired');
    }
    if (signer.role === SignerRole.CC)
      throw new BadRequestException('Carbon-copy recipients cannot decline');
    if (!isVerificationComplete(signer.check)) {
      throw new ForbiddenException('Verify your identity before responding to this document');
    }
    if (signer.status === SignerStatus.SIGNED) throw new ConflictException('Already signed');
    if (signer.status === SignerStatus.DECLINED)
      throw new ConflictException('Signing session was declined');
    if (
      signer.status &&
      signer.status !== SignerStatus.INVITED &&
      signer.status !== SignerStatus.VIEWED
    ) {
      throw new ConflictException('Signing session is not ready for a response');
    }
    if (!(await this.canSignerAct(signer))) {
      throw new ConflictException('Not your turn — this request is in sequential order');
    }

    await this.prisma.signer.update({
      where: { id: signer.id },
      data: { status: SignerStatus.DECLINED },
    });
    await this.recordEvent(signer.requestId, SignatureEventType.DECLINED, signer.id, {
      ...ctx,
      reason,
    });

    // In sequential mode the next signer never gets activated once someone declines.
    if (signer.request.mode === SigningMode.SEQUENTIAL) {
      await this.prisma.signingRequest.update({
        where: { id: signer.requestId },
        data: { status: DocumentStatus.IN_PROGRESS },
      });
    }
    return { success: true };
  }

  // ------------------------------------------- signer identity checks ----

  /**
   * Emails a fresh one-time code to the signer, when the sender asked for an
   * email identity check. Rate limited to one code a minute; the code itself
   * is never returned by the API.
   */
  async requestEmailCode(token: string) {
    const signer = await this.activeSignerForVerification(token);
    const check = signer.check;
    if (!check?.requireEmailCode) {
      throw new BadRequestException('Email verification is not required for this signer');
    }
    const now = new Date();
    const wait = emailCodeResendSeconds(check.emailCodeSentAt, now);
    if (wait > 0) {
      throw new HttpException(
        `Wait ${wait} second(s) before requesting another code`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const code = generateEmailCode();
    const expiresAt = new Date(now.getTime() + EMAIL_CODE_TTL_MS);
    const codeHash = hashEmailCode(code, this.verificationSecret());
    await this.prisma.signerCheck.update({
      where: { signerId: signer.id },
      data: {
        emailCodeHash: codeHash,
        emailCodeExpiresAt: expiresAt,
        emailCodeSentAt: now,
        emailCodeAttempts: 0,
      },
    });

    const documentTitle = signer.request.title ?? signer.request.document.title;
    let sent = false;
    try {
      sent = await this.mailer.sendSignerCodeMail({
        signerName: signer.name,
        signerEmail: signer.email,
        documentTitle,
        code,
        expiresInMinutes: Math.round(EMAIL_CODE_TTL_MS / 60_000),
        organizationId: signer.request.organizationId,
      });
    } catch (error) {
      // The mail did not go out: clear the send marker so the signer can retry
      // at once instead of waiting out the resend window for a code they never
      // received.
      await this.prisma.signerCheck.update({
        where: { signerId: signer.id },
        data: { emailCodeSentAt: null, emailCodeHash: null, emailCodeExpiresAt: null },
      });
      throw error;
    }
    if (!sent && process.env.NODE_ENV !== 'production') {
      // Local development without SMTP: surface the code in the API log so the
      // flow can be exercised, as SignuDoc writes mail to a local outbox.
      this.logger.warn(
        `[dev] SMTP not configured — verification code for ${signer.email}: ${code}`,
      );
    }

    return {
      sent: true,
      expiresAt,
      expiresInMinutes: Math.round(EMAIL_CODE_TTL_MS / 60_000),
      resendAfterSeconds: EMAIL_CODE_RESEND_SECONDS,
    };
  }

  /** Checks the emailed one-time code and records the verification event. */
  async verifyEmailCode(token: string, code: string | undefined, ctx: ClientContext = {}) {
    const signer = await this.activeSignerForVerification(token);
    const check = signer.check;
    if (!check?.requireEmailCode) {
      throw new BadRequestException('Email verification is not required for this signer');
    }
    if (!check.emailCodeHash || !check.emailCodeExpiresAt) {
      throw new BadRequestException('Request a verification code first');
    }
    if (check.emailCodeExpiresAt.getTime() < Date.now()) {
      throw new BadRequestException('That code has expired — request a new one');
    }
    if (check.emailCodeAttempts >= EMAIL_CODE_MAX_ATTEMPTS) {
      throw new HttpException(
        'Too many incorrect attempts — request a new code',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const normalized = normalizeCode(String(code ?? ''));
    if (
      !/^\d{6}$/.test(normalized) ||
      !checkEmailCode(normalized, check.emailCodeHash, this.verificationSecret())
    ) {
      await this.prisma.signerCheck.update({
        where: { signerId: signer.id },
        data: { emailCodeAttempts: { increment: 1 } },
      });
      throw new BadRequestException('That code is not correct');
    }

    const verifiedMethod = addSatisfiedMethod(check.verifiedMethod, 'email_code');
    await this.prisma.signerCheck.update({
      where: { signerId: signer.id },
      data: {
        verifiedAt: new Date(),
        verifiedMethod,
        emailCodeHash: null,
        emailCodeAttempts: 0,
      },
    });
    await this.recordEvent(signer.requestId, SignatureEventType.VERIFIED, signer.id, {
      method: 'email_code',
      ...ctx,
    });
    return { success: true, verified: true, methods: satisfiedMethods(verifiedMethod) };
  }

  /** Checks the access code the sender handed over and records the event. */
  async verifyAccessCode(token: string, code: string | undefined, ctx: ClientContext = {}) {
    const signer = await this.activeSignerForVerification(token);
    const check = signer.check;
    if (!check?.accessCodeHash) {
      throw new BadRequestException('An access code is not required for this signer');
    }
    const now = new Date();
    if (check.accessCodeLockedUntil && check.accessCodeLockedUntil > now) {
      throw new HttpException(
        'Too many incorrect attempts — try again later',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const supplied = normalizeCode(String(code ?? ''));
    if (!supplied || !checkAccessCode(supplied, check.accessCodeHash)) {
      // Atomic increment: parallel guesses each take a slot, so the attempt cap
      // cannot be exceeded by firing requests at the same time.
      const updated = await this.prisma.signerCheck.update({
        where: { signerId: signer.id },
        data: { accessCodeAttempts: { increment: 1 } },
        select: { accessCodeAttempts: true },
      });
      const locked = updated.accessCodeAttempts >= ACCESS_CODE_MAX_ATTEMPTS;
      if (locked) {
        await this.prisma.signerCheck.update({
          where: { signerId: signer.id },
          data: {
            accessCodeAttempts: 0,
            accessCodeLockedUntil: new Date(now.getTime() + ACCESS_CODE_LOCK_MS),
          },
        });
      }
      throw new BadRequestException(
        locked
          ? 'Too many incorrect attempts — try again in 15 minutes'
          : 'That access code is not correct',
      );
    }

    const verifiedMethod = addSatisfiedMethod(check.verifiedMethod, 'access_code');
    await this.prisma.signerCheck.update({
      where: { signerId: signer.id },
      data: {
        verifiedAt: now,
        verifiedMethod,
        accessCodeAttempts: 0,
        accessCodeLockedUntil: null,
      },
    });
    await this.recordEvent(signer.requestId, SignatureEventType.VERIFIED, signer.id, {
      method: 'access_code',
      ...ctx,
    });
    return { success: true, verified: true, methods: satisfiedMethods(verifiedMethod) };
  }

  /** A signer whose link is active and can still be verified. */
  private async activeSignerForVerification(token: string) {
    const signer = await this.prisma.signer.findUnique({
      where: { token },
      include: {
        request: {
          include: { document: { select: { title: true } } },
        },
        check: true,
      },
    });
    if (!signer) throw new NotFoundException('Signing session not found');
    if (!['AWAITING_SIGNATURE', 'IN_PROGRESS'].includes(signer.request.status)) {
      throw new ConflictException('This signing request is no longer active');
    }
    if (signer.request.deadline && signer.request.deadline < new Date()) {
      await this.markRequestExpired(signer.requestId);
      throw new ConflictException('This signing request has expired');
    }
    if (signer.role === SignerRole.CC) {
      throw new BadRequestException('Carbon-copy recipients cannot verify a signing session');
    }
    if (signer.status === SignerStatus.SIGNED) throw new ConflictException('Already signed');
    if (signer.status === SignerStatus.DECLINED) {
      throw new ConflictException('Signing session was declined');
    }
    return signer;
  }

  /** Signer-scoped event history (used by the signer UI + evidence display). */
  async publicEvents(token: string) {
    const signer = await this.prisma.signer.findUnique({
      where: { token },
      include: { request: { select: { status: true } } },
    });
    if (!signer || !['AWAITING_SIGNATURE', 'IN_PROGRESS'].includes(signer.request.status)) {
      throw new NotFoundException('Session not found');
    }
    const events = await this.prisma.signatureEvent.findMany({
      where: { requestId: signer.requestId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, type: true, createdAt: true, metadata: true },
    });
    return {
      requestId: signer.requestId,
      signerId: signer.id,
      events: events.map((event) => ({
        ...event,
        metadata: this.publicEventMetadata(event.type, event.metadata),
      })),
    };
  }

  // ------------------------------------------------- sender controls ------

  /**
   * Corrects a signer's email or name after the request went out. A changed
   * email rotates the signing token (the old link stops working), puts the
   * signer back to INVITED, sends a fresh invitation and resets any passed
   * identity check so the new mailbox must verify again. The change itself is
   * written to the audit trail.
   */
  async correctSigner(
    user: AuthenticatedUser,
    requestId: string,
    signerId: string,
    input: { email?: string; name?: string },
  ) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');
    const request = await this.prisma.signingRequest.findFirst({
      where: { id: requestId, organizationId: orgId },
      include: { signers: { include: { check: true } } },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    if (
      request.status !== DocumentStatus.AWAITING_SIGNATURE &&
      request.status !== DocumentStatus.IN_PROGRESS
    ) {
      throw new ConflictException('Only an active request can be corrected');
    }
    const signer = request.signers.find((candidate) => candidate.id === signerId);
    if (!signer) throw new NotFoundException('Signer not found on this request');
    if (signer.status === SignerStatus.SIGNED) {
      throw new ConflictException('That signer has already signed');
    }
    if (signer.status === SignerStatus.DECLINED) {
      throw new ConflictException('That signer declined this request');
    }

    const nextEmail = input.email !== undefined ? input.email.toLowerCase().trim() : signer.email;
    if (!nextEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
      throw new BadRequestException('Enter a valid email address');
    }
    const nextName = input.name !== undefined ? input.name.trim() || null : signer.name;
    if (nextEmail === signer.email && nextName === signer.name) {
      return { success: true, changed: false };
    }
    if (
      nextEmail !== signer.email &&
      request.signers.some(
        (candidate) => candidate.id !== signer.id && candidate.email.toLowerCase() === nextEmail,
      )
    ) {
      throw new BadRequestException('Another signer on this request already uses that email');
    }

    const emailChanged = nextEmail !== signer.email;
    let nextStatus = signer.status;
    if (emailChanged) {
      const earlierUnsigned = request.signers.some(
        (candidate) =>
          candidate.id !== signer.id &&
          candidate.role !== SignerRole.CC &&
          candidate.orderIndex < signer.orderIndex &&
          candidate.status !== SignerStatus.SIGNED,
      );
      nextStatus =
        request.mode === SigningMode.SEQUENTIAL && earlierUnsigned
          ? SignerStatus.PENDING
          : SignerStatus.INVITED;
    }

    const updatedSigner = await this.prisma.signer.update({
      where: { id: signer.id },
      data: {
        email: nextEmail,
        name: nextName,
        ...(emailChanged
          ? {
              token: this.generateToken(),
              status: nextStatus,
              viewedAt: null,
            }
          : {}),
      },
    });
    if (emailChanged && signer.check) {
      await this.prisma.signerCheck.update({
        where: { signerId: signer.id },
        data: {
          verifiedAt: null,
          verifiedMethod: null,
          accessCodeAttempts: 0,
          accessCodeLockedUntil: null,
          emailCodeHash: null,
          emailCodeExpiresAt: null,
          emailCodeAttempts: 0,
          emailCodeSentAt: null,
        },
      });
    }
    const notified = emailChanged && nextStatus === SignerStatus.INVITED;
    if (notified) await this.enqueueInvites(requestId, [signer.id]);
    await this.recordEvent(requestId, SignatureEventType.SIGNER_CORRECTED, signer.id, {
      signerId: signer.id,
      previousEmail: signer.email,
      email: nextEmail,
      previousName: signer.name,
      name: nextName,
      notified,
      correctedBy: user.email,
    });

    return {
      success: true,
      changed: true,
      signer: {
        id: updatedSigner.id,
        email: updatedSigner.email,
        name: updatedSigner.name,
        role: updatedSigner.role,
        status: updatedSigner.status,
        orderIndex: updatedSigner.orderIndex,
      },
    };
  }

  /**
   * Copies an existing request into a fresh one on the same document: same
   * signers, order, mode, message and field placements, with new signing links
   * and every field value cleared. Identity check settings are copied (the
   * access code hash travels, so the same code keeps working). Invitations go
   * out unless `sendInvites` is false.
   */
  async copyRequest(
    user: AuthenticatedUser,
    requestId: string,
    options: { sendInvites?: boolean; deadline?: Date } = {},
  ) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');
    const source = await this.prisma.signingRequest.findFirst({
      where: { id: requestId, organizationId: orgId },
      include: {
        document: { select: { id: true, title: true } },
        signers: { orderBy: { orderIndex: 'asc' }, include: { check: true } },
        fields: { orderBy: [{ pageNumber: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!source) throw new NotFoundException('Signing request not found');
    if (source.signers.length === 0) {
      throw new BadRequestException('The request has no signers to copy');
    }

    const created = await this.prisma.signingRequest.create({
      data: {
        organizationId: orgId,
        documentId: source.documentId,
        title: source.title ?? source.document.title,
        message: source.message,
        deadline: options.deadline ?? null,
        mode: source.mode,
        status: DocumentStatus.AWAITING_SIGNATURE,
        createdById: user.id,
        signers: {
          create: source.signers.map((signer, index) => ({
            email: signer.email,
            name: signer.name,
            role: signer.role,
            orderIndex: signer.orderIndex,
            status:
              source.mode === SigningMode.SEQUENTIAL && index > 0
                ? SignerStatus.PENDING
                : SignerStatus.INVITED,
            token: this.generateToken(),
            check:
              signer.role !== SignerRole.CC && signer.check
                ? {
                    create: {
                      accessCodeHash: signer.check.accessCodeHash,
                      requireEmailCode: signer.check.requireEmailCode,
                    },
                  }
                : undefined,
          })),
        },
      },
      include: { signers: { orderBy: { orderIndex: 'asc' } } },
    });

    const newSignerByOrder = new Map(created.signers.map((s) => [s.orderIndex, s.id]));
    const oldOrderBySigner = new Map(source.signers.map((s) => [s.id, s.orderIndex]));
    if (source.fields.length > 0) {
      await this.prisma.requestField.createMany({
        data: source.fields.map((field) => ({
          requestId: created.id,
          signerId: field.signerId
            ? (newSignerByOrder.get(oldOrderBySigner.get(field.signerId) ?? 0) ?? null)
            : null,
          type: field.type,
          name: field.name,
          key: field.key,
          isRequired: field.isRequired,
          pageNumber: field.pageNumber,
          x: field.x,
          y: field.y,
          width: field.width,
          height: field.height,
          options: field.options ?? undefined,
        })),
      });
    }

    await this.prisma.document.update({
      where: { id: source.documentId },
      data: { status: DocumentStatus.AWAITING_SIGNATURE },
    });
    await this.recordEvent(created.id, SignatureEventType.CREATED, null, {
      createdBy: user.email,
      copiedFrom: source.id,
      ...(source.fields.length ? { fieldsPlaced: source.fields.length } : {}),
    });

    const invitedSigners = created.signers.filter((s) => s.status === SignerStatus.INVITED);
    if (options.sendInvites !== false) {
      await this.enqueueInvites(
        created.id,
        invitedSigners.map((s) => s.id),
      );
      await this.emitWebhookForRequest('request.sent', created.id, {
        signerIds: invitedSigners.map((s) => s.id),
      });
    }

    return this.prisma.signingRequest.findUniqueOrThrow({
      where: { id: created.id },
      include: { signers: { orderBy: { orderIndex: 'asc' } }, document: true },
    });
  }

  /** Seals (or re-seals) a completed request's signed copy and certificate. */
  async finalize(user: AuthenticatedUser, id: string) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');
    const request = await this.prisma.signingRequest.findFirst({
      where: { id, organizationId: orgId },
      select: { id: true, status: true },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    if (request.status !== DocumentStatus.COMPLETED) {
      throw new ConflictException('Only a completed request can be sealed');
    }
    const result = await this.seals.finalizeRequest(id);
    return { success: true, ...result };
  }

  /** Presigned download for the sealed signed copy or the audit certificate. */
  async downloadArtifact(user: AuthenticatedUser, id: string, artifact: 'signed' | 'certificate') {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');
    const request = await this.prisma.signingRequest.findFirst({
      where: { id, organizationId: orgId },
      select: {
        id: true,
        title: true,
        sealedPdfKey: true,
        sealedPdfSha256: true,
        certificatePdfKey: true,
        evidenceSha256: true,
        document: { select: { title: true, fileName: true } },
      },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    const key = artifact === 'certificate' ? request.certificatePdfKey : request.sealedPdfKey;
    if (!key) {
      throw new NotFoundException(
        artifact === 'certificate'
          ? 'The audit certificate is not available for this request'
          : 'The sealed signed copy is not available for this request',
      );
    }
    const base =
      (request.title ?? request.document.title)
        .replace(/[^\w.-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'document';
    return {
      url: await this.minio.getPresignedUrl(key, 300),
      sha256: artifact === 'certificate' ? request.evidenceSha256 : request.sealedPdfSha256,
      fileName: `${base}-${artifact === 'certificate' ? 'certificate' : 'signed'}.pdf`,
    };
  }

  // ------------------------------------------------------------ control ----
  async cancel(user: AuthenticatedUser, id: string, reason?: string) {
    const orgId = user.org?.id!;
    const request = await this.prisma.signingRequest.findFirst({
      where: { id, organizationId: orgId },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    if (request.status === 'COMPLETED')
      throw new ConflictException('Cannot cancel a completed request');

    await this.prisma.signingRequest.update({
      where: { id },
      data: { status: DocumentStatus.CANCELLED }, // us-english-ignore: wire status value
    });
    await this.prisma.document.update({
      where: { id: request.documentId },
      data: { status: DocumentStatus.CANCELLED }, // us-english-ignore: wire status value
    });
    const canceledType = SignatureEventType.CANCELLED; // us-english-ignore: wire status value
    await this.recordEvent(id, canceledType, null, {
      reason,
      cancelledBy: user.email, // us-english-ignore: wire status value
    });
    return { success: true };
  }

  /**
   * Removes a completed signing request whose document has been soft-deleted.
   * The request's signers (with their checks), signatures, events, fields and
   * workflow rules go with it through the schema's cascade rules. Sealed
   * artifacts stay in object storage on purpose. Because the request's own
   * history is removed, a summary is written to the audit log in the same
   * transaction, so a deletion cannot commit without its audit row.
   */
  async deleteRequest(user: AuthenticatedUser, id: string) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');
    await this.prisma.$transaction(async (tx) => {
      const request = await tx.signingRequest.findFirst({
        where: { id, organizationId: orgId },
        select: {
          id: true,
          documentId: true,
          status: true,
          sealedPdfKey: true,
          sealedPdfSha256: true,
          certificatePdfKey: true,
          evidenceSha256: true,
          auditHeadHash: true,
          document: { select: { deletedAt: true } },
          _count: { select: { signers: true, signatures: true, events: true, fields: true } },
        },
      });
      if (!request) throw new NotFoundException('Signing request not found');
      if (request.status !== DocumentStatus.COMPLETED) {
        throw new ConflictException('Only a completed request can be deleted');
      }
      if (!request.document.deletedAt) {
        throw new ConflictException('Soft-delete the document before deleting its signing request');
      }

      try {
        await tx.signingRequest.delete({ where: { id: request.id } });
      } catch (error) {
        // Another delete won the race after this read.
        if ((error as { code?: string }).code === 'P2025') {
          throw new NotFoundException('Signing request not found');
        }
        throw error;
      }
      // The global AuditInterceptor also logs the HTTP DELETE. This row is the
      // durable record of what the removed request contained.
      await tx.auditLog.create({
        data: {
          organizationId: orgId,
          actorUserId: user.id,
          actorEmail: user.email,
          action: 'SIGNING_REQUEST_DELETED',
          resourceType: 'signing_request',
          resourceId: request.id,
          outcome: AuditOutcome.SUCCESS,
          metadata: {
            documentId: request.documentId,
            status: request.status,
            sealedPdfKey: request.sealedPdfKey,
            sealedPdfSha256: request.sealedPdfSha256,
            certificatePdfKey: request.certificatePdfKey,
            evidenceSha256: request.evidenceSha256,
            auditHeadHash: request.auditHeadHash,
            signers: request._count.signers,
            signatures: request._count.signatures,
            events: request._count.events,
            fields: request._count.fields,
          },
        },
      });
    });
    return { success: true };
  }

  async remind(
    user: AuthenticatedUser,
    id: string,
    signerId?: string,
  ): Promise<{ success: boolean; enqueued: number }> {
    const orgId = user.org?.id!;
    const request = await this.prisma.signingRequest.findFirst({
      where: { id, organizationId: orgId },
    });
    if (!request) throw new NotFoundException('Signing request not found');

    if (
      request.status !== DocumentStatus.AWAITING_SIGNATURE &&
      request.status !== DocumentStatus.IN_PROGRESS
    ) {
      throw new ConflictException('This request is no longer awaiting signatures');
    }

    const targets = await this.eligibleReminderTargets(request, {
      minIntervalMs: 24 * 60 * 60 * 1000, // throttle: one per signer per 24h
      // Someone asking for a reminder is a deliberate act, so the cap that
      // stops automatic reminders becoming harassment does not apply to it.
      maxReminders: Number.POSITIVE_INFINITY,
      signerId,
    });

    const enqueued = await this.dispatchReminders(id, targets, { requestedBy: user.email });
    return { success: true, enqueued };
  }

  /**
   * Automatic reminders for requests nobody has acted on (issue #82).
   *
   * Driven by the `sweep-reminders` repeatable job on the signing queue, so a
   * deployment whose API is not running reminds nobody — the queue metrics make
   * that visible rather than silent.
   *
   * Scope is deliberately narrow: awaiting signatures, not past its deadline, and
   * only signers whose turn has actually come.
   */
  async sweepDueReminders(): Promise<{ requests: number; enqueued: number }> {
    // With no mail transport the mailer only records what it would have sent,
    // so sweeping would write REMINDED events for reminders nobody received and
    // burn each signer's cap — after which the real reminders would never go
    // out. Better to remind nobody than to exhaust the budget invisibly.
    if (!(this.config.get<string>('smtp.host') ?? '')) {
      return { requests: 0, enqueued: 0 };
    }

    const afterDays = this.config.get<number>('reminders.afterDays') ?? 3;
    const maxReminders = this.config.get<number>('reminders.max') ?? 3;

    const requests = await this.prisma.signingRequest.findMany({
      where: {
        status: { in: [DocumentStatus.AWAITING_SIGNATURE, DocumentStatus.IN_PROGRESS] },
        OR: [{ deadline: null }, { deadline: { gt: new Date() } }],
        signers: { some: { status: { in: [SignerStatus.INVITED, SignerStatus.VIEWED] } } },
      },
      select: { id: true, mode: true },
    });

    let enqueued = 0;
    for (const request of requests) {
      const targets = await this.eligibleReminderTargets(request, {
        minIntervalMs: afterDays * 24 * 60 * 60 * 1000,
        maxReminders,
      });
      enqueued += await this.dispatchReminders(request.id, targets, { automatic: true });
    }

    return { requests: requests.length, enqueued };
  }

  /**
   * Signers it is worth reminding right now: still invited or viewed, not
   * reminded inside `minIntervalMs`, under `maxReminders`, and — in a sequential
   * flow — whose turn it is. The last of those is the one the first version
   * missed: chasing someone the request has not reached yet is noise, and it
   * tells the signer a document is waiting that they cannot sign.
   */
  private async eligibleReminderTargets(
    request: { id: string; mode: SigningMode },
    options: { minIntervalMs: number; maxReminders: number; signerId?: string },
  ): Promise<{ id: string; reminderCount: number }[]> {
    const signers = await this.prisma.signer.findMany({
      where: {
        requestId: request.id,
        ...(options.signerId ? { id: options.signerId } : {}),
        status: { in: [SignerStatus.INVITED, SignerStatus.VIEWED] },
      },
      include: { request: { select: { mode: true, status: true } } },
    });

    const since = new Date(Date.now() - options.minIntervalMs);
    const recent = await this.prisma.signatureEvent.findMany({
      where: {
        requestId: request.id,
        type: SignatureEventType.REMINDED,
        createdAt: { gt: since },
      },
    });
    const recentlyReminded = new Set(recent.map((e) => e.signerId).filter(Boolean));

    const targets: { id: string; reminderCount: number }[] = [];
    for (const signer of signers) {
      if (recentlyReminded.has(signer.id)) continue;
      if (signer.reminderCount >= options.maxReminders) continue;
      if (!(await this.canSignerAct(signer))) continue;
      targets.push({ id: signer.id, reminderCount: signer.reminderCount });
    }
    return targets;
  }

  /** Queues the reminder mails and writes the trail for each one. */
  private async dispatchReminders(
    requestId: string,
    targets: { id: string; reminderCount: number }[],
    metadata: Record<string, unknown>,
  ): Promise<number> {
    for (const signer of targets) {
      await this.signingQueue.add(
        'send-signing-reminder',
        {
          requestId,
          signerId: signer.id,
          attempt: signer.reminderCount + 1,
          // Without this the processor treats the job as an invitation and sends
          // the invite template, which is what every reminder did before.
          kind: 'reminder',
        },
        { delay: 0 },
      );
      await this.prisma.signer.update({
        where: { id: signer.id },
        data: { reminderCount: { increment: 1 } },
      });
      await this.recordEvent(requestId, SignatureEventType.REMINDED, signer.id, metadata);
    }
    return targets.length;
  }

  /** Certificate / audit evidence report for a request. */
  async evidenceReport(user: AuthenticatedUser, id: string) {
    const orgId = user.org?.id!;
    const request = await this.prisma.signingRequest.findFirst({
      where: { id, organizationId: orgId },
      include: {
        document: { select: { id: true, title: true, fileName: true, checksumSha256: true } },
        signers: {
          include: {
            signatures: true,
            check: {
              select: {
                accessCodeHash: true,
                requireEmailCode: true,
                verifiedAt: true,
                verifiedMethod: true,
              },
            },
          },
        },
        events: { orderBy: { createdAt: 'asc' } },
        signatures: true,
        fields: { orderBy: [{ pageNumber: 'asc' }, { createdAt: 'asc' }] },
        createdBy: { select: { displayName: true, email: true } },
      },
    });
    if (!request) throw new NotFoundException('Signing request not found');

    return {
      reportId: randomUUID(),
      generatedAt: new Date().toISOString(),
      requestId: request.id,
      document: request.document,
      mode: request.mode,
      status: request.status,
      // Tamper evidence: the chain check over this request's events, and what
      // sealed artifacts exist for the completed request.
      auditIntegrity: this.auditIntegrity(request.events, request),
      artifacts: request.completedAt
        ? {
            ready: Boolean(request.sealedPdfSha256 || request.evidenceSha256),
            sealedPdfSha256: request.sealedPdfSha256 ?? null,
            evidenceSha256: request.evidenceSha256 ?? null,
            finalizedAt: request.finalizedAt ?? null,
            signedCopy: request.sealedPdfKey ? 'sealed' : 'not available',
            certificate: request.certificatePdfKey ? 'sealed' : 'not available',
          }
        : null,
      // The header fields the retired platform's "Certificate of Completion"
      // drew, so a verifier comparing the two is not missing one: the request's
      // own timestamps, who originated it, the signer count, and the
      // tamper-evidence anchor (issues #84, docs/OpenSignParity.md §3).
      summary: {
        createdAt: request.createdAt,
        completedAt: request.completedAt,
        signerCount: request.signers.filter((s) => s.role !== SignerRole.CC).length,
        originator: request.createdBy
          ? { name: request.createdBy.displayName, email: request.createdBy.email }
          : null,
        documentHash: request.document.checksumSha256,
      },
      // The certificate carries the tenant's identity too (issue #87) — the old
      // page had an `Organization :` line, and a branded deployment should not
      // issue a certificate that names another company.
      branding: await this.branding.forOrganization(request.organizationId),
      envelope: {
        signers: request.signers.map((s) => ({
          email: s.email,
          name: s.name,
          role: s.role,
          status: s.status,
          // "Viewed on" on the old certificate — present on the signer row but
          // dropped by the report until now.
          viewedAt: s.viewedAt,
          signedAt: s.signedAt,
          authMethod: s.authMethod,
          consentedAt: s.consentedAt ?? null,
          consentVersion: s.consentVersion ?? null,
          verification: {
            required: requiredSignerChecks(
              s.check
                ? {
                    accessCodeHash: s.check.accessCodeHash,
                    requireEmailCode: s.check.requireEmailCode,
                  }
                : null,
            ),
            satisfied: satisfiedMethods(s.check?.verifiedMethod),
            verifiedAt: s.check?.verifiedAt ?? null,
          },
          // The placed fields this signer filled, with their values — the half of
          // the evidence that a template-based envelope adds beyond the signature
          // itself, and which used to be dropped on the floor entirely.
          fields: request.fields
            .filter((f) => f.signerId === s.id)
            .map((f) => ({
              id: f.id,
              key: f.key,
              name: f.name,
              type: f.type,
              pageNumber: f.pageNumber,
              required: f.isRequired,
              value: f.value,
              filledAt: f.filledAt,
            })),
          signatures: s.signatures.map((sig) => ({
            id: sig.id,
            type: sig.type,
            imageKey: sig.imageKey ?? null,
            certificateId: sig.certificateId,
            certificateSerial: sig.certificateSerial,
            signedHash: sig.signedHash,
            signatureValue: sig.signatureValue,
            signatureFormat: sig.signatureFormat,
            cryptoAlgorithm: sig.cryptoAlgorithm,
            identityAssurance: sig.identityAssurance,
            ipAddress: sig.ipAddress,
            signedAt: sig.signedAt,
          })),
        })),
      },
      auditTrail: request.events.map((e) => ({
        type: e.type,
        at: e.createdAt,
        signerId: e.signerId,
        metadata: e.metadata,
        ipAddress: e.ipAddress,
        userAgent: e.userAgent,
        sequence: e.sequence ?? null,
        prevHash: e.prevHash ?? null,
        rowHash: e.rowHash ?? null,
      })),
      statement: this.buildComplianceStatement(request.events),
    };
  }

  // ------------------------------------------------------- in person ------
  /**
   * Hands a signing session to a signer who is present, so they sign on this
   * device with no email round trip (in-person signing, #88).
   *
   * The session this opens is the ordinary guest session — the token is the
   * credential whether it arrives by email or by hand — so nothing about what
   * the signer sees is new. What is new is that an operator can *get* that
   * session: until now the only way a signing link left the system was an
   * invitation email, which made `sendInvites: false` a draft that could never
   * be signed rather than a request that could be handed over.
   *
   * Handing over a signing credential is a deliberate act, so it is gated on
   * `signing.send`, scoped to the caller's tenant, and written to the trail as
   * its own event (`HANDED_OVER`): "an operator took this link" is not
   * "an invitation was emailed", and a reader of the evidence must be able to
   * tell them apart. The signer is marked `in_person`, which `sign()` carries
   * into the signature, because the IP and user agent recorded for an in-person
   * signature belong to the operator's device — that is exactly the difference
   * the evidence has to show rather than hide.
   *
   * A signer who may not act yet is refused here instead of at the device: a
   * link that opens onto "not your turn" is a worse failure than a refusal that
   * says why, and the operator is standing beside the signer either way.
   */
  async inPersonSession(user: AuthenticatedUser, id: string, signerId?: string) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');

    const request = await this.prisma.signingRequest.findFirst({
      where: { id, organizationId: orgId },
      include: { signers: { orderBy: { orderIndex: 'asc' } } },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    if (!['AWAITING_SIGNATURE', 'IN_PROGRESS'].includes(request.status)) {
      throw new ConflictException('This signing request is no longer active');
    }
    if (request.deadline && request.deadline < new Date()) {
      await this.markRequestExpired(request.id);
      throw new ConflictException('This signing request has expired');
    }

    const candidates = request.signers.filter((signer) => signer.role !== SignerRole.CC);
    const waiting = candidates.filter(
      (signer) => signer.status === SignerStatus.INVITED || signer.status === SignerStatus.VIEWED,
    );
    let signer: (typeof candidates)[number] | undefined;
    if (signerId) {
      signer = candidates.find((candidate) => candidate.id === signerId);
      if (!signer) throw new NotFoundException('That signer is not on this request');
    } else if (waiting.length === 1) {
      signer = waiting[0];
    } else if (waiting.length === 0) {
      throw new NotFoundException('No signer is waiting to sign on this request');
    } else {
      // A parallel request releases everyone at once, so "the signer present" is
      // ambiguous and guessing could put the device in the wrong hands.
      throw new BadRequestException(
        'signerId is required: more than one signer may sign on this request at once',
      );
    }

    if (signer.status === SignerStatus.SIGNED)
      throw new ConflictException('That signer has already signed');
    if (signer.status === SignerStatus.DECLINED)
      throw new ConflictException('That signer declined this request');
    if (
      !this.canSignNow(request.mode, signer) ||
      !(await this.canSignerAct({
        id: signer.id,
        requestId: signer.requestId,
        role: signer.role,
        orderIndex: signer.orderIndex,
        status: signer.status,
        request: { mode: request.mode, status: request.status },
      }))
    ) {
      throw new ConflictException("It is not that signer's turn yet");
    }

    await this.prisma.signer.update({
      where: { id: signer.id },
      data: { authMethod: 'in_person' },
    });
    await this.recordEvent(request.id, SignatureEventType.HANDED_OVER, signer.id, {
      handedOverBy: user.email,
      inPerson: true,
    });

    return {
      requestId: request.id,
      signerId: signer.id,
      signerEmail: signer.email,
      url: `${this.webUrl().replace(/\/$/, '')}/sign/${signer.token}`,
    };
  }

  /**
   * Creates a request the caller signs themselves, and returns the link to open
   * on this device ("Sign yourself", roadmap §W2).
   *
   * Every other way to get a document signed ends in someone else's inbox; this
   * one hands the link back to the sender, so a document that only needs one
   * signature does not need a second party to exist. The shape is the in-person
   * handover's — create the request with the caller as its only signer and return
   * the signing link instead of emailing it (`sendInvites: false`). Two things
   * are deliberately different. The signer row is linked to the caller's user
   * (`userId`), so the session is recognized as an OIDC identity rather than an
   * anonymous guest token — the evidence for an account holder should not read
   * like a stranger's. And no `HANDED_OVER` event is written: an operator putting
   * a device in someone else's hands is a different fact from a sender signing
   * their own document, and the trail must not conflate them. The signature is
   * recorded through the ordinary public room, so IP, timestamp and content hash
   * are still captured.
   *
   * The request is not bare: the caller names a `templateId`, and that template's
   * placements are copied onto the request and bound to the caller's signer row,
   * so the room opens with the fields the sender placed — and they land in the
   * evidence — instead of an empty page. A document that already carries a
   * template link needs no `templateId`; one that does not would otherwise send
   * itself a blank page, which is what this flow exists to stop. Templates are
   * tenant-scoped, so the id is checked before anything is created.
   */
  async selfSign(user: AuthenticatedUser, documentId: string, templateId?: string) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');

    if (templateId) {
      const template = await this.prisma.template.findFirst({
        where: { id: templateId, organizationId: orgId },
        select: { id: true },
      });
      if (!template) throw new NotFoundException('Template not found');
    }

    const request = await this.createRequest(user, {
      documentId,
      templateId,
      mode: SigningMode.PARALLEL,
      signers: [
        {
          email: user.email,
          name: user.displayName ?? undefined,
          role: SignerRole.SIGNER,
          orderIndex: 0,
        },
      ],
      sendInvites: false,
    });

    const signer = request.signers[0];
    await this.prisma.signer.update({
      where: { id: signer.id },
      data: { userId: user.id },
    });

    const fieldsPlaced = await this.prisma.requestField.count({
      where: { requestId: request.id, signerId: signer.id },
    });

    return {
      requestId: request.id,
      signerId: signer.id,
      fieldsPlaced,
      url: `${this.webUrl().replace(/\/$/, '')}/sign/${signer.token}`,
    };
  }

  /**
   * The web app's origin — the same value the invitation mailer builds its
   * signing links from, so a link handed over and a link emailed are the same
   * URL and a change to one cannot silently diverge from the other.
   */
  private webUrl(): string {
    return (
      this.config.get<string>('app.webUrl') ??
      process.env.WEB_URL ??
      'https://app.signara.innotel.us'
    );
  }

  /** Creates (or resets) the always-on demo signing session behind /sign/demo. */
  private async ensureDemoSession(): Promise<void> {
    const org = await this.prisma.organization.upsert({
      where: { slug: DEMO_ORG_SLUG },
      update: { status: 'ACTIVE' },
      create: { name: 'Signara Demo', slug: DEMO_ORG_SLUG, status: 'ACTIVE' },
    });

    // Remove any previous demo artifacts (a completed demo resets on next
    // visit). Deleting the document cascades its requests, signers, events.
    await this.prisma.signer.deleteMany({ where: { token: DEMO_TOKEN } });
    await this.prisma.document.deleteMany({
      where: { organizationId: org.id, title: DEMO_DOC_TITLE },
    });

    const pdf = this.demoPdf();
    const checksum = createHash('sha256').update(pdf).digest('hex');
    const fileKey = `${org.id}/documents/signara-demo-agreement.pdf`;
    await this.minio.put(fileKey, pdf, 'application/pdf', checksum);

    const document = await this.prisma.document.create({
      data: {
        organizationId: org.id,
        title: DEMO_DOC_TITLE,
        description: 'A sample agreement used by the Signara demo signing room.',
        fileName: 'signara-demo-agreement.pdf',
        fileKey,
        contentType: 'application/pdf',
        sizeBytes: pdf.length,
        checksumSha256: checksum,
        status: DocumentStatus.DRAFT,
      },
    });

    const request = await this.prisma.signingRequest.create({
      data: {
        organizationId: org.id,
        documentId: document.id,
        title: 'Signara Demo Agreement',
        message:
          'This is a self-serve demo. Sign it to see how Signara records the signature, timestamps it, and keeps an audit trail.',
        status: DocumentStatus.AWAITING_SIGNATURE,
        mode: SigningMode.PARALLEL,
      },
    });

    const signer = await this.prisma.signer.create({
      data: {
        requestId: request.id,
        email: DEMO_SIGNER_EMAIL,
        name: 'Demo Signer',
        role: SignerRole.SIGNER,
        orderIndex: 0,
        status: SignerStatus.INVITED,
        token: DEMO_TOKEN,
        authMethod: 'email',
      },
    });
    // The demo gets its own placements, because the demo is the only way most
    // visitors ever see the signing room: if placed fields are invisible here
    // they are invisible to everyone deciding whether they exist.
    await this.prisma.requestField.createMany({
      data: [
        {
          requestId: request.id,
          signerId: signer.id,
          type: FieldType.NAME,
          name: 'Full name',
          key: 'full_name',
          pageNumber: 1,
          x: 10,
          y: 62,
          width: 34,
          height: 6,
        },
        {
          requestId: request.id,
          signerId: signer.id,
          type: FieldType.DATE,
          name: 'Date',
          key: 'date',
          pageNumber: 1,
          x: 50,
          y: 62,
          width: 22,
          height: 6,
        },
        {
          requestId: request.id,
          signerId: signer.id,
          type: FieldType.COMPANY,
          name: 'Company',
          key: 'company',
          isRequired: false,
          pageNumber: 1,
          x: 10,
          y: 70,
          width: 34,
          height: 6,
        },
        {
          requestId: request.id,
          signerId: signer.id,
          type: FieldType.SIGNATURE,
          name: 'Signature',
          key: 'signature',
          pageNumber: 1,
          x: 10,
          y: 80,
          width: 34,
          height: 8,
        },
        {
          requestId: request.id,
          signerId: signer.id,
          type: FieldType.CHECKBOX,
          name: 'I agree to the terms',
          key: 'agree',
          pageNumber: 1,
          x: 50,
          y: 80,
          width: 6,
          height: 6,
        },
      ],
    });
    await this.recordEvent(request.id, SignatureEventType.CREATED, null, {
      createdBy: 'demo',
    });
  }

  /** A tiny but valid single-page PDF describing the demo. */
  private demoPdf(): Buffer {
    const objects: Record<number, string> = {
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    };
    const stream =
      'BT /F1 18 Tf 72 730 Td (Signara Demo Agreement) Tj ET\n' +
      'BT /F1 11 Tf 72 700 Td (This is a sample agreement for the Signara demo signing room.) Tj ET\n' +
      'BT /F1 11 Tf 72 684 Td (Sign it to see how an electronic signature is recorded with a full audit trail.) Tj ET\n';
    objects[4] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`;

    let out = '%PDF-1.4\n';
    const offsets: number[] = [];
    for (let i = 1; i <= 5; i++) {
      offsets[i] = Buffer.byteLength(out);
      out += `${i} 0 obj\n${objects[i]}\nendobj\n`;
    }
    const xrefPos = Buffer.byteLength(out);
    out += 'xref\n0 6\n0000000000 65535 f \n';
    for (let i = 1; i <= 5; i++) {
      out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    out += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    return Buffer.from(out, 'utf8');
  }

  // ------------------------------------------------------------ helpers ----
  private canSignNow(
    mode: SigningMode,
    signer: { role: SignerRole; orderIndex: number; status: SignerStatus },
  ): boolean {
    if (signer.role === SignerRole.APPROVER) return true;
    if (mode === SigningMode.PARALLEL) return true;
    return signer.status === SignerStatus.INVITED || signer.status === SignerStatus.VIEWED;
  }

  /** Checks the current request state so a sequential token cannot skip ahead. */
  private async canSignerAct(signer: {
    id: string;
    requestId: string;
    role: SignerRole;
    orderIndex: number;
    status: SignerStatus;
    request: { mode: SigningMode; status?: DocumentStatus };
  }): Promise<boolean> {
    if (signer.role === SignerRole.CC) return false;
    if (signer.request.mode === SigningMode.PARALLEL) return true;
    const earlier =
      (await this.prisma.signer.findMany({
        where: {
          requestId: signer.requestId,
          orderIndex: { lt: signer.orderIndex },
          role: { not: SignerRole.CC },
        },
        select: { status: true },
      })) ?? [];
    return earlier.every((candidate) => candidate.status === SignerStatus.SIGNED);
  }

  /** Advances the workflow after a signature event. */
  private async advanceWorkflow(requestId: string, mode: SigningMode): Promise<void> {
    const request = await this.prisma.signingRequest.findUnique({
      where: { id: requestId },
      include: { signers: { orderBy: { orderIndex: 'asc' } } },
    });
    if (!request) return;

    const signers = request.signers;
    const allSigned = signers.every(
      (s) => s.role === SignerRole.CC || s.status === SignerStatus.SIGNED,
    );

    if (allSigned) {
      await this.prisma.signingRequest.update({
        where: { id: requestId },
        data: { status: DocumentStatus.COMPLETED, completedAt: new Date() },
      });
      await this.prisma.document.update({
        where: { id: request.documentId },
        data: { status: DocumentStatus.COMPLETED },
      });
      await this.recordEvent(requestId, SignatureEventType.SIGNED, null, { completed: true });
      await this.enqueueCompletionMail(requestId);
      // Seal the signed copy and the audit certificate. A failure here must not
      // undo or hide a signature that was already collected: it is logged and
      // the sender can retry from the document page.
      try {
        await this.seals.finalizeRequest(requestId);
      } catch (error) {
        this.logger.warn(
          `could not seal completed request ${requestId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return;
    }

    if (mode === SigningMode.SEQUENTIAL) {
      // Reveal the next unsigned signer
      const next = signers.find(
        (s) => s.role !== SignerRole.CC && s.status === SignerStatus.PENDING,
      );
      if (next) {
        await this.prisma.signer.update({
          where: { id: next.id },
          data: { status: SignerStatus.INVITED },
        });
        await this.enqueueInvites(requestId, [next.id]);
      }
    }
  }

  private async markRequestExpired(requestId: string): Promise<void> {
    await this.prisma.signingRequest.update({
      where: { id: requestId },
      data: { status: DocumentStatus.EXPIRED },
    });
    await this.recordEvent(requestId, SignatureEventType.EXPIRED, null, {});
  }

  /**
   * Appends one event to the request's tamper-evident chain.
   *
   * The advisory lock serializes writers of the same request's chain until the
   * surrounding transaction ends, so two events cannot take the same place in
   * the chain and a rollback cannot delete the head while another event is
   * chaining to it.
   */
  private async recordEvent(
    requestId: string,
    type: SignatureEventType,
    signerId: string | null,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const id = randomUUID();
    const createdAt = new Date();
    const ipAddress = typeof metadata.ipAddress === 'string' ? metadata.ipAddress : null;
    const userAgent =
      typeof metadata.userAgent === 'string' ? metadata.userAgent.slice(0, 500) : null;
    const storedMetadata = normalizeMetadataForChain(metadata) as Prisma.InputJsonValue;

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${requestId}, 7))`;
      const previous = await tx.signatureEvent.findFirst({
        where: { requestId, sequence: { not: null } },
        orderBy: { sequence: 'desc' },
        select: { sequence: true, rowHash: true },
      });
      const sequence = (previous?.sequence ?? 0) + 1;
      const previousHash = previous?.rowHash ?? null;
      const rowHash = computeEventRowHash(previousHash, {
        id,
        requestId,
        signerId,
        type,
        metadata: storedMetadata,
        ipAddress,
        userAgent,
        createdAt: createdAt.toISOString(),
        sequence,
      });
      await tx.signatureEvent.create({
        data: {
          id,
          requestId,
          signerId,
          type,
          metadata: storedMetadata,
          ipAddress: ipAddress ?? undefined,
          userAgent: userAgent ?? undefined,
          createdAt,
          sequence,
          prevHash: previousHash,
          rowHash,
        },
      });
    });

    // Webhooks are emitted here rather than at each call site so the two event
    // histories cannot drift: every audited event is also the webhook trigger.
    const event = webhookEventFor(type, metadata);
    if (event) await this.emitWebhookForRequest(event, requestId, { signerId, ...metadata });
  }

  /**
   * Recomputes the chain over this request's chained events and checks it
   * against the anchor stored when the request was sealed. Unchained legacy
   * events (written before the chain existed) are counted, not failed.
   */
  private auditIntegrity(
    events: EvidenceEventRow[],
    anchor?: {
      auditHeadHash?: string | null;
      auditFingerprint?: string | null;
      auditEventCount?: number | null;
    } | null,
  ) {
    return buildAuditIntegrity(
      events,
      anchor
        ? {
            headHash: anchor.auditHeadHash ?? null,
            fingerprint: anchor.auditFingerprint ?? null,
            chainedEvents: anchor.auditEventCount ?? null,
          }
        : null,
    );
  }

  private verificationSecret(): string {
    const secret = this.config.get<string>('auth.jwtAccessSecret') ?? '';
    if (!secret) {
      throw new Error('JWT_ACCESS_SECRET is required for signer email codes');
    }
    return secret;
  }

  /** Stores a drawn signature PNG in object storage and returns its key. */
  private async storeDrawnSignature(
    signatureData: string | undefined,
    organizationId: string,
    requestId: string,
  ): Promise<string> {
    const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(signatureData ?? '');
    if (!match) {
      throw new BadRequestException('A drawn signature must be a PNG data URL');
    }
    const bytes = Buffer.from(match[1], 'base64');
    if (bytes.length === 0 || bytes.length > 512 * 1024) {
      throw new BadRequestException('The drawn signature must be 512 KB or less');
    }
    const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (!bytes.subarray(0, 8).equals(pngMagic)) {
      throw new BadRequestException('The drawn signature is not a valid PNG image');
    }
    const imageKey = `${organizationId}/signatures/${requestId}/${randomUUID()}.png`;
    await this.minio.put(imageKey, bytes, 'image/png', sha256Hex(bytes));
    return imageKey;
  }

  /**
   * Queues a tenant webhook for a request. Failure here is logged, never thrown:
   * a subscriber being misconfigured must not stop a signature being collected.
   */
  private async emitWebhookForRequest(
    event: WebhookEvent,
    requestId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      const request = await this.prisma.signingRequest.findUnique({
        where: { id: requestId },
        select: { organizationId: true },
      });
      if (!request) return;
      await this.webhooks.emit(event, {
        organizationId: request.organizationId,
        requestId,
        payload,
      });
    } catch (err) {
      this.logger.warn(
        `Webhook ${event} for request ${requestId} not queued: ${(err as Error).message}`,
      );
    }
  }

  private generateToken(): string {
    return `sgn_${randomBytes(24).toString('base64url')}`;
  }

  private async computeContentHash(
    fileKey: string,
    signerEmail: string,
    requestId: string,
  ): Promise<string> {
    const buffer = await this.minio.getBuffer(fileKey);
    return createHash('sha256')
      .update(buffer)
      .update(`|signer=${signerEmail}|request=${requestId}|`)
      .digest('hex');
  }

  /** The placements this signer must fill on this request. */
  private async requestFieldsForSigner(requestId: string, signerId: string) {
    return this.prisma.requestField.findMany({
      where: { requestId, signerId },
      orderBy: [{ pageNumber: 'asc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * A document's template placements, bound later to concrete signers.
   *
   * `assigneeOrder` indexes the request's signers, so a template written for two
   * signers refuses to send to one instead of dropping the second signer's
   * fields without saying so.
   */
  private async loadTemplatePlacements(
    templateId: string | null,
    signerCount: number,
  ): Promise<TemplateField[]> {
    if (!templateId) return [];
    const fields = await this.prisma.templateField.findMany({
      where: { templateId },
      orderBy: [{ pageNumber: 'asc' }, { createdAt: 'asc' }],
    });
    const outOfRange = fields.find((field) => field.assigneeOrder >= signerCount);
    if (outOfRange) {
      throw new BadRequestException(
        `Template field '${outOfRange.name ?? outOfRange.type}' is assigned to signer ` +
          `${outOfRange.assigneeOrder + 1}, but this request has ${signerCount} signer(s)`,
      );
    }
    // An attachment is placeable and editable, but the signing room cannot yet
    // collect a file into a request. Sending anyway would hand the signer a
    // required field they can never satisfy, so the envelope is refused where the
    // sender can still act on it. This is the one type still short of end-to-end.
    const attachment = fields.find((field) => field.type === FieldType.ATTACHMENT);
    if (attachment) {
      throw new BadRequestException(
        `Template field '${attachment.name ?? attachment.type}' is an attachment, which a signing ` +
          'room cannot collect yet: remove it before sending',
      );
    }
    return fields;
  }

  /**
   * Copies template placements onto the request and binds each to the signer row
   * that `assigneeOrder` names. A copy, not a reference: template updates replace
   * their fields wholesale, and a live request's placements (and its evidence)
   * must not change under it.
   */
  private placementsForRequest(
    requestId: string,
    placements: TemplateField[],
    signers: Array<{ id: string; orderIndex: number }>,
  ): Prisma.RequestFieldCreateManyInput[] {
    const signerByOrder = new Map(signers.map((s) => [s.orderIndex, s.id]));
    return placements.map((field) => ({
      requestId,
      signerId: signerByOrder.get(field.assigneeOrder) ?? null,
      type: field.type,
      name: field.name,
      key: field.key,
      isRequired: field.isRequired,
      pageNumber: field.pageNumber,
      x: field.x,
      y: field.y,
      width: field.width,
      height: field.height,
      options: field.options ?? undefined,
    }));
  }

  /**
   * Validates the values a signer submitted against their placements, and
   * refuses the signature if a required one is missing.
   *
   * A request with no placements (every request that predates templates carrying
   * fields, and the demo's own) enforces nothing, which is why this is keyed off
   * the placements rather than off the caller having sent a `fields` payload.
   */
  private async resolveFieldValues(
    requestId: string,
    signerId: string,
    input: FieldValueInput[] | undefined,
  ): Promise<Array<{ id: string; value: unknown }>> {
    const requested = await this.requestFieldsForSigner(requestId, signerId);
    if (requested.length === 0) return [];

    const submitted = new Map((input ?? []).map((f) => [f.id, f.value]));
    const unknown = [...submitted.keys()].filter((id) => !requested.some((f) => f.id === id));
    if (unknown.length) {
      throw new BadRequestException(`Unknown field(s) for this signer: ${unknown.join(', ')}`);
    }

    const isEmpty = (value: unknown) =>
      value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

    const missing = requested.filter((f) => f.isRequired && isEmpty(submitted.get(f.id)));
    if (missing.length) {
      throw new BadRequestException(
        `Complete the required field(s) first: ${missing.map((f) => f.name ?? f.type).join(', ')}`,
      );
    }

    return requested
      .filter((f) => submitted.has(f.id))
      .map((f) => ({ id: f.id, value: submitted.get(f.id) }));
  }

  /** Writes the signer's values onto the placements, timestamped as evidence. */
  private async captureFieldValues(values: Array<{ id: string; value: unknown }>): Promise<void> {
    if (!values.length) return;
    const filledAt = new Date();
    await this.prisma.$transaction(
      values.map((field) =>
        this.prisma.requestField.update({
          where: { id: field.id },
          data: {
            value: field.value === null ? Prisma.JsonNull : (field.value as Prisma.InputJsonValue),
            filledAt,
          },
        }),
      ),
    );
  }

  /**
   * Queues the originator's completion email (issue #83). A job, like the
   * invites, so a mail failure retries without touching the signature that
   * triggered it. The stable `jobId` keeps a re-fired completion from emailing
   * the originator twice.
   */
  private async enqueueCompletionMail(requestId: string): Promise<void> {
    await this.signingQueue.add(
      'send-completion-mail',
      { requestId },
      { delay: 0, attempts: 5, jobId: `completion-${requestId}` },
    );
  }

  private async enqueueInvites(requestId: string, signerIds: string[]): Promise<void> {
    for (const signerId of signerIds) {
      await this.signingQueue.add(
        'send-signing-invite',
        { requestId, signerId },
        { delay: 0, attempts: 5 },
      );
    }
  }

  private publicEventMetadata(
    type: string,
    metadata: Prisma.JsonValue | null,
  ): Record<string, boolean> | null {
    if (
      type !== SignatureEventType.SIGNED ||
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata)
    ) {
      return null;
    }
    return { completed: (metadata as Record<string, unknown>).completed === true };
  }

  private buildComplianceStatement(events: Array<{ type: string; createdAt: Date }>): string {
    const signedCount = events.filter((e) => e.type === 'SIGNED').length;
    return `This document was processed through Signara's signing workflow. ${signedCount} signature event(s) were recorded with timestamped, audit-trail evidence. See eIDAS Article 25 and ESIGN (15 U.S.C. § 7001) for legal acceptance of electronic signatures.`;
  }
}

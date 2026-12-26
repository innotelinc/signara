import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  DocumentStatus,
  FieldType,
  SignatureEventType,
  SigningMode,
  SignerRole,
  SignerStatus,
} from '@prisma/client';
import { SignaturesService } from './signatures.service';
import { PrismaService } from '../../prisma/prisma.service';
import { MinioService } from '../../storage/minio.service';
import { CertificatesService } from '../certificates/certificates.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { BrandingService } from '../branding/branding.service';
import { PLATFORM_BRANDING } from '../branding/branding';
import { EmailService } from '../mailer/mailer.service';
import { DocumentSealService } from './seal.service';
import { computeEventRowHash } from './audit-chain';
import { hashAccessCode, hashEmailCode } from './signer-verification';
import { Queue } from 'bullmq';

describe('SignaturesService', () => {
  let service: SignaturesService;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const prismaMock: Record<string, any> = {
    signingRequest: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    },
    signer: {
      findUnique: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
    },
    document: { findFirst: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn() },
    signature: { create: jest.fn() },
    signatureEvent: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
    signerCheck: { update: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    templateField: { findMany: jest.fn() },
    template: { findFirst: jest.fn() },
    requestField: {
      findMany: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    auditLog: { create: jest.fn() },
    $executeRaw: jest.fn().mockResolvedValue(0),
    // Array form runs the queries; callback form runs the interactive
    // transaction against this same mock, so both call styles work.
    $transaction: jest.fn((arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: unknown) => Promise<unknown>)(prismaMock)
        : Promise.all(arg as Promise<unknown>[]),
    ),
  };

  const queueMock = { add: jest.fn().mockResolvedValue(undefined) } as unknown as Queue;
  const webhooksMock = { emit: jest.fn().mockResolvedValue(1) };
  // Mutable, and reset per test, so no case inherits another's configuration.
  let configValues: Record<string, unknown> = {};
  const configMock = {
    get: jest.fn((key: string) => configValues[key]),
  } as unknown as ConfigService;
  const minioMock = {
    getBuffer: jest.fn().mockResolvedValue(Buffer.from('pdf-bytes')),
    getPresignedUrl: jest.fn().mockResolvedValue('https://minio.test/document.pdf'),
    put: jest.fn().mockResolvedValue({ key: 'stored' }),
    delete: jest.fn().mockResolvedValue(undefined),
  } as unknown as MinioService;
  const mailerMock = {
    sendSignerCodeMail: jest.fn().mockResolvedValue(true),
    isConfigured: jest.fn().mockReturnValue(true),
  };
  const sealMock = {
    finalizeRequest: jest.fn().mockResolvedValue({
      sealedPdfSha256: 'sealed-sha',
      evidenceSha256: 'evidence-sha',
      finalizedAt: new Date(),
    }),
  };

  const user = {
    id: 'u-1',
    email: 'owner@signara.local',
    displayName: 'Owner',
    platformRole: 'USER' as const,
    sub: 'sub-1',
    groups: [],
    org: { id: 'org-1', slug: 'acme', role: 'OWNER', permissions: [] },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    // clearAllMocks keeps implementations, so these two would otherwise leak
    // between cases (`findUnique` is set to a value by the webhook tests).
    prismaMock.signingRequest.findUnique.mockReset();
    webhooksMock.emit.mockReset().mockResolvedValue(1);
    // Reset rather than clear: `clearAllMocks` leaves implementations, and these
    // two must answer an array (a request with no placements) for every case that
    // does not set them up itself.
    prismaMock.templateField.findMany.mockReset().mockResolvedValue([]);
    prismaMock.signatureEvent.findFirst.mockReset().mockResolvedValue(null);
    prismaMock.signatureEvent.findMany.mockReset().mockResolvedValue([]);
    prismaMock.signerCheck.update.mockReset().mockResolvedValue({ accessCodeAttempts: 1 });
    prismaMock.signer.findMany.mockReset().mockResolvedValue([]);
    mailerMock.sendSignerCodeMail.mockReset().mockResolvedValue(true);
    sealMock.finalizeRequest.mockReset().mockResolvedValue({
      sealedPdfSha256: 'sealed-sha',
      evidenceSha256: 'evidence-sha',
      finalizedAt: new Date(),
    });
    prismaMock.requestField.findMany.mockReset().mockResolvedValue([]);
    prismaMock.requestField.update.mockReset().mockResolvedValue({});
    // A request with no placements is the default; cases that place fields set it.
    prismaMock.requestField.createMany.mockReset().mockResolvedValue({ count: 0 });
    prismaMock.requestField.count.mockReset().mockResolvedValue(0);
    prismaMock.template.findFirst.mockReset().mockResolvedValue(null);
    configValues = {
      'reminders.afterDays': 3,
      'reminders.max': 3,
      'reminders.sweepIntervalMinutes': 360,
      'smtp.host': 'smtp.example.com',
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        SignaturesService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MinioService, useValue: minioMock },
        { provide: CertificatesService, useValue: { signWithCertificate: jest.fn() } },
        { provide: ConfigService, useValue: configMock },
        { provide: 'BullQueue_signing', useValue: queueMock },
        { provide: WebhooksService, useValue: webhooksMock },
        {
          provide: BrandingService,
          useValue: { forOrganization: jest.fn().mockResolvedValue(PLATFORM_BRANDING) },
        },
        { provide: EmailService, useValue: mailerMock },
        { provide: DocumentSealService, useValue: sealMock },
      ],
    }).compile();

    service = moduleRef.get(SignaturesService);
  });

  describe('createRequest', () => {
    it('creates a sequential request with the first signer invited', async () => {
      const document = { id: 'doc-1', status: 'DRAFT', title: 'Contract' };
      const created = {
        id: 'req-1',
        organizationId: 'org-1',
        documentId: 'doc-1',
        status: 'AWAITING_SIGNATURE',
        mode: 'SEQUENTIAL',
        signers: [
          { id: 's-1', email: 'a@x.io', status: 'INVITED' },
          { id: 's-2', email: 'b@x.io', status: 'PENDING' },
        ],
        document,
      };

      prismaMock.document.findFirst.mockResolvedValue(document);
      prismaMock.signingRequest.create.mockResolvedValue(created);
      prismaMock.signingRequest.findUniqueOrThrow.mockResolvedValue({ ...created, document });

      const result = await service.createRequest(user, {
        documentId: 'doc-1',
        signers: [
          { email: 'a@x.io', orderIndex: 0 },
          { email: 'b@x.io', orderIndex: 1 },
        ],
        mode: SigningMode.SEQUENTIAL,
      });

      expect(prismaMock.document.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: DocumentStatus.AWAITING_SIGNATURE } }),
      );
      // In sequential mode only signer 1 (index 0) is invited initially
      expect(created.signers[0].status).toBe(SignerStatus.INVITED);
      expect(created.signers[1].status).toBe(SignerStatus.PENDING);
      expect(queueMock.add).toHaveBeenCalledTimes(1);
      expect(result).toBeDefined();
    });

    it('rejects duplicate signer emails', async () => {
      prismaMock.document.findFirst.mockResolvedValue({ id: 'doc-1', status: 'DRAFT' });
      await expect(
        service.createRequest(user, {
          documentId: 'doc-1',
          signers: [{ email: 'a@x.io' }, { email: 'A@x.io' }],
        }),
      ).rejects.toThrow('Duplicate signer emails');
    });

    it('rejects an empty signer list', async () => {
      prismaMock.document.findFirst.mockResolvedValue({ id: 'doc-1', status: 'DRAFT' });
      await expect(
        service.createRequest(user, { documentId: 'doc-1', signers: [] }),
      ).rejects.toThrow('At least one signer is required');
    });
  });

  describe('webhook event mapping (issue #85)', () => {
    type RecordEvent = (
      requestId: string,
      type: SignatureEventType,
      signerId: string | null,
      metadata: Record<string, unknown>,
    ) => Promise<void>;

    // The mapping is the contract with subscribers, so it is pinned directly:
    // every audited event maps to exactly one webhook event, or deliberately
    // to none. Getting this wrong is invisible until a customer notices.
    const record = (type: SignatureEventType, metadata: Record<string, unknown> = {}) =>
      (service as unknown as { recordEvent: RecordEvent }).recordEvent(
        'req-1',
        type,
        's-1',
        metadata,
      );

    beforeEach(() => {
      prismaMock.signingRequest.findUnique.mockResolvedValue({ organizationId: 'org-1' });
    });

    it.each([
      [SignatureEventType.CREATED, {}, 'request.created'],
      [SignatureEventType.VIEWED, {}, 'request.viewed'],
      [SignatureEventType.SIGNED, {}, 'request.signed'],
      [SignatureEventType.SIGNED, { completed: true }, 'request.completed'],
      [SignatureEventType.DECLINED, {}, 'request.declined'],
      [SignatureEventType.CANCELLED, {}, 'request.cancelled'], // us-english-ignore: wire status value
      [SignatureEventType.EXPIRED, {}, 'request.expired'],
      [SignatureEventType.REMINDED, {}, 'request.reminded'],
    ])('maps %s to %s', async (type, metadata, expected) => {
      await record(type as SignatureEventType, metadata as Record<string, unknown>);
      expect(webhooksMock.emit).toHaveBeenCalledWith(
        expected,
        expect.objectContaining({ organizationId: 'org-1', requestId: 'req-1' }),
      );
    });

    it.each([
      SignatureEventType.INVITED,
      SignatureEventType.VOIDED,
      SignatureEventType.APPROVED,
      SignatureEventType.REJECTED,
      SignatureEventType.DOWNLOADED,
      SignatureEventType.EMAIL_FAILED,
      // A handover is deliberately not a delivery: nothing was sent to a
      // subscriber's signer, so `request.sent` would be a lie.
      SignatureEventType.HANDED_OVER,
    ])('emits nothing for the internal event %s', async (type) => {
      await record(type as SignatureEventType);
      expect(webhooksMock.emit).not.toHaveBeenCalled();
    });

    it('still records the audit event when the webhook fan-out fails', async () => {
      webhooksMock.emit.mockRejectedValueOnce(new Error('redis unavailable'));
      await expect(record(SignatureEventType.SIGNED)).resolves.toBeUndefined();
      expect(prismaMock.signatureEvent.create).toHaveBeenCalled();
    });
  });

  describe('decline in sequential mode', () => {
    it('flips the request to IN_PROGRESS after a decline', async () => {
      prismaMock.signer.findUnique.mockResolvedValue({
        id: 's-1',
        requestId: 'req-1',
        request: { mode: SigningMode.SEQUENTIAL, status: 'AWAITING_SIGNATURE' },
      });
      await service.decline('tok-123', 'Not applicable');
      expect(prismaMock.signer.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: SignerStatus.DECLINED } }),
      );
      expect(prismaMock.signingRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: DocumentStatus.IN_PROGRESS } }),
      );
    });
  });

  describe('reminders (issue #82)', () => {
    const request = {
      id: 'req-1',
      organizationId: 'org-1',
      status: DocumentStatus.AWAITING_SIGNATURE,
      mode: SigningMode.SEQUENTIAL,
    };

    const signerRow = (over: Record<string, unknown> = {}) => ({
      id: 's-1',
      requestId: 'req-1',
      role: SignerRole.SIGNER,
      orderIndex: 0,
      status: SignerStatus.INVITED,
      reminderCount: 0,
      request: { mode: SigningMode.SEQUENTIAL, status: DocumentStatus.AWAITING_SIGNATURE },
      ...over,
    });

    it('queues the mail as a reminder, not an invitation', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(request);
      prismaMock.signer.findMany.mockReset();
      prismaMock.signer.findMany
        .mockResolvedValueOnce([signerRow()]) // eligibleReminderTargets
        .mockResolvedValue([]); // canSignerAct: nobody earlier to wait on
      prismaMock.signatureEvent.findMany.mockResolvedValue([]);

      const result = await service.remind(user, 'req-1');

      expect(result).toEqual({ success: true, enqueued: 1 });
      expect(queueMock.add).toHaveBeenCalledWith(
        'send-signing-reminder',
        expect.objectContaining({ kind: 'reminder', signerId: 's-1' }),
        expect.anything(),
      );
    });

    it('does not chase a signer the sequential flow has not reached', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(request);
      prismaMock.signer.findMany.mockReset();
      prismaMock.signer.findMany
        .mockResolvedValueOnce([signerRow({ id: 's-2', orderIndex: 1 })])
        // canSignerAct: the signer ahead of s-2 is still INVITED, so s-2's turn
        // has not come.
        .mockResolvedValue([{ status: SignerStatus.INVITED }]);
      prismaMock.signatureEvent.findMany.mockResolvedValue([]);

      const result = await service.remind(user, 'req-1', 's-2');

      expect(result.enqueued).toBe(0);
      expect(queueMock.add).not.toHaveBeenCalled();
    });

    it('refuses a reminder once the request is no longer awaiting signatures', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue({
        ...request,
        status: DocumentStatus.COMPLETED,
      });

      await expect(service.remind(user, 'req-1')).rejects.toThrow('no longer awaiting signatures');
    });

    it('does nothing when no mail transport is configured', async () => {
      configValues['smtp.host'] = '';
      prismaMock.signingRequest.findMany.mockResolvedValue([
        { id: 'req-1', mode: SigningMode.PARALLEL },
      ]);

      const result = await service.sweepDueReminders();

      expect(result).toEqual({ requests: 0, enqueued: 0 });
      // Not even the lookup should happen: with nowhere to send, a swept request
      // would only get a phantom REMINDED event and a spent reminder slot.
      expect(prismaMock.signingRequest.findMany).not.toHaveBeenCalled();
      expect(queueMock.add).not.toHaveBeenCalled();
    });

    it('sweeps due requests and stops at the reminder cap', async () => {
      prismaMock.signingRequest.findMany.mockResolvedValue([
        { id: 'req-1', mode: SigningMode.PARALLEL },
      ]);
      prismaMock.signer.findMany.mockReset();
      prismaMock.signer.findMany.mockResolvedValue([
        signerRow({ request: { mode: SigningMode.PARALLEL, status: 'AWAITING_SIGNATURE' } }),
        signerRow({
          id: 's-2',
          orderIndex: 1,
          status: SignerStatus.VIEWED,
          reminderCount: 3, // at REMINDER_MAX, so it must be left alone
          request: { mode: SigningMode.PARALLEL, status: 'AWAITING_SIGNATURE' },
        }),
      ]);
      prismaMock.signatureEvent.findMany.mockResolvedValue([]);

      const result = await service.sweepDueReminders();

      expect(result).toEqual({ requests: 1, enqueued: 1 });
      expect(queueMock.add).toHaveBeenCalledTimes(1);
      expect(queueMock.add).toHaveBeenCalledWith(
        'send-signing-reminder',
        expect.objectContaining({ signerId: 's-1', kind: 'reminder' }),
        expect.anything(),
      );
    });
  });

  describe('in-person signing (issue #88)', () => {
    const signerRow = (over: Record<string, unknown> = {}) => ({
      id: 's-1',
      requestId: 'req-1',
      email: 'signer@x.io',
      role: SignerRole.SIGNER,
      orderIndex: 0,
      status: SignerStatus.INVITED,
      token: 'sgn_token_one',
      authMethod: null,
      userId: null,
      ...over,
    });

    const requestRow = (over: Record<string, unknown> = {}) => ({
      id: 'req-1',
      organizationId: 'org-1',
      status: DocumentStatus.AWAITING_SIGNATURE,
      mode: SigningMode.SEQUENTIAL,
      deadline: null,
      signers: [signerRow(), signerRow({ id: 's-2', orderIndex: 1, status: SignerStatus.PENDING })],
      ...over,
    });

    beforeEach(() => {
      configValues['app.webUrl'] = 'https://app.example.test/';
    });

    it('hands the waiting signer a link and queues no mail', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(requestRow());
      prismaMock.signer.findMany.mockResolvedValue([]);

      const result = await service.inPersonSession(user, 'req-1');

      // The URL is the same one the invitation mailer would have sent, built the
      // same way — a handover must not produce a link the signing room treats
      // differently.
      expect(result).toEqual({
        requestId: 'req-1',
        signerId: 's-1',
        signerEmail: 'signer@x.io',
        url: 'https://app.example.test/sign/sgn_token_one',
      });
      // Marked on the signer, because that is what reaches the signature.
      expect(prismaMock.signer.update).toHaveBeenCalledWith({
        where: { id: 's-1' },
        data: { authMethod: 'in_person' },
      });
      // Its own event, not an INVITED: the trail has to tell a handover from an
      // emailed invitation.
      expect(prismaMock.signatureEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: SignatureEventType.HANDED_OVER,
          signerId: 's-1',
          metadata: expect.objectContaining({ handedOverBy: user.email, inPerson: true }),
        }),
      });
      // The whole point: no email round trip.
      expect(queueMock.add).not.toHaveBeenCalled();
    });

    it('refuses a signer the sequential flow has not reached', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(requestRow());
      prismaMock.signer.findMany.mockResolvedValue([{ status: SignerStatus.INVITED }]);

      await expect(service.inPersonSession(user, 'req-1', 's-2')).rejects.toThrow(
        "It is not that signer's turn yet",
      );
      expect(prismaMock.signer.update).not.toHaveBeenCalled();
    });

    it('refuses to guess which signer is present on a parallel request', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        requestRow({
          mode: SigningMode.PARALLEL,
          signers: [
            signerRow(),
            signerRow({ id: 's-2', orderIndex: 1, status: SignerStatus.INVITED }),
          ],
        }),
      );

      await expect(service.inPersonSession(user, 'req-1')).rejects.toThrow('signerId is required');
      // Nothing was marked and nothing was recorded: a refused handover must not
      // leave a trace that says one happened.
      expect(prismaMock.signer.update).not.toHaveBeenCalled();
      expect(prismaMock.signatureEvent.create).not.toHaveBeenCalled();
    });

    it('hands over a named signer when a parallel request releases several', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        requestRow({
          mode: SigningMode.PARALLEL,
          signers: [
            signerRow(),
            signerRow({
              id: 's-2',
              orderIndex: 1,
              email: 'second@x.io',
              status: SignerStatus.INVITED,
              token: 'sgn_token_two',
            }),
          ],
        }),
      );
      prismaMock.signer.findMany.mockResolvedValue([]);

      const result = await service.inPersonSession(user, 'req-1', 's-2');

      expect(result).toEqual({
        requestId: 'req-1',
        signerId: 's-2',
        signerEmail: 'second@x.io',
        url: 'https://app.example.test/sign/sgn_token_two',
      });
    });

    it('never hands a carbon-copy recipient a signing session', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        requestRow({
          signers: [signerRow({ id: 'cc-1', role: SignerRole.CC, status: SignerStatus.INVITED })],
        }),
      );

      await expect(service.inPersonSession(user, 'req-1', 'cc-1')).rejects.toThrow(
        'not on this request',
      );
    });

    it('refuses a signer who has already signed', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        requestRow({ signers: [signerRow({ status: SignerStatus.SIGNED })] }),
      );

      await expect(service.inPersonSession(user, 'req-1', 's-1')).rejects.toThrow('already signed');
    });

    it('refuses a request that is no longer active', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        requestRow({ status: DocumentStatus.COMPLETED }),
      );

      await expect(service.inPersonSession(user, 'req-1')).rejects.toThrow('no longer active');
    });

    it('expires a request whose deadline has passed instead of handing it over', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        requestRow({ deadline: new Date(Date.now() - 60_000) }),
      );

      await expect(service.inPersonSession(user, 'req-1')).rejects.toThrow('expired');
      expect(prismaMock.signingRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: DocumentStatus.EXPIRED } }),
      );
    });

    it('refuses when no signer is waiting at all', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        requestRow({
          signers: [signerRow({ status: SignerStatus.SIGNED })],
        }),
      );

      await expect(service.inPersonSession(user, 'req-1')).rejects.toThrow('No signer is waiting');
    });

    it('carries the handover into the signature it produces', async () => {
      // The signature records the operator's IP and user agent — that is what a
      // handover means — so the trail has to say *why* those are not the
      // signer's, which is the inPerson marker on the SIGNED event.
      prismaMock.signer.findUnique.mockResolvedValue({
        id: 's-1',
        requestId: 'req-1',
        email: 'signer@x.io',
        role: SignerRole.SIGNER,
        status: SignerStatus.VIEWED,
        orderIndex: 0,
        authMethod: 'in_person',
        userId: null,
        request: {
          status: DocumentStatus.AWAITING_SIGNATURE,
          documentId: 'doc-1',
          mode: SigningMode.PARALLEL,
          organizationId: 'org-1',
          deadline: null,
        },
      });
      prismaMock.document.findUniqueOrThrow.mockResolvedValue({
        id: 'doc-1',
        fileKey: 'org-1/documents/doc-1.pdf',
      });
      prismaMock.signature.create.mockResolvedValue({
        id: 'sig-1',
        type: 'TYPED',
        certificateSerial: null,
        certificateId: null,
      });
      prismaMock.signingRequest.findUnique.mockResolvedValue({
        id: 'req-1',
        documentId: 'doc-1',
        signers: [],
      });

      await service.sign(
        'sgn_token_one',
        { type: 'TYPED', consent: true },
        {
          ipAddress: '10.0.0.9',
          userAgent: 'reception-tablet',
        },
      );

      expect(prismaMock.signatureEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: SignatureEventType.SIGNED,
          ipAddress: '10.0.0.9',
          metadata: expect.objectContaining({ inPerson: true }),
        }),
      });
    });
  });

  describe('sign yourself (roadmap W2)', () => {
    beforeEach(() => {
      configValues['app.webUrl'] = 'https://app.example.test/';
    });

    const selfSigner = {
      id: 's-1',
      email: user.email,
      role: SignerRole.SIGNER,
      orderIndex: 0,
      status: SignerStatus.INVITED,
      token: 'sgn_self_one',
    };

    /** A placement saved on a template, as createRequest would read it. */
    const placement = (over: Record<string, unknown> = {}) => ({
      id: 'tf-1',
      templateId: 'tpl-1',
      type: FieldType.NAME,
      name: 'Full name',
      key: 'full_name',
      isRequired: true,
      pageNumber: 1,
      assigneeOrder: 0,
      x: 10,
      y: 20,
      width: 30,
      height: 40,
      options: null,
      ...over,
    });

    /** The request createRequest builds, with the caller as its only signer. */
    function primeRequest(document: Record<string, unknown>) {
      prismaMock.document.findFirst.mockResolvedValue(document);
      prismaMock.signingRequest.create.mockResolvedValue({
        id: 'req-1',
        signers: [selfSigner],
      });
      prismaMock.signingRequest.findUniqueOrThrow.mockResolvedValue({
        id: 'req-1',
        signers: [selfSigner],
        document,
      });
    }

    it('creates a request for the caller as its only signer and hands back the link', async () => {
      const document = { id: 'doc-1', status: 'DRAFT', title: 'Contract', templateId: null };
      const signer = {
        id: 's-1',
        email: user.email,
        role: SignerRole.SIGNER,
        orderIndex: 0,
        status: SignerStatus.INVITED,
        token: 'sgn_self_one',
      };
      prismaMock.document.findFirst.mockResolvedValue(document);
      prismaMock.signingRequest.create.mockResolvedValue({ id: 'req-1', signers: [signer] });
      prismaMock.signingRequest.findUniqueOrThrow.mockResolvedValue({
        id: 'req-1',
        signers: [signer],
        document,
      });

      const result = await service.selfSign(user, 'doc-1');

      expect(result).toEqual({
        requestId: 'req-1',
        signerId: 's-1',
        // No template named and none on the document: nothing was placed, which
        // the response says out loud rather than leaving the caller to find out
        // in the room.
        fieldsPlaced: 0,
        url: 'https://app.example.test/sign/sgn_self_one',
      });
      // Parallel, one signer, and no email: this is the caller signing, so no
      // invitation goes out and nobody has to wait their turn.
      expect(prismaMock.signingRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            mode: SigningMode.PARALLEL,
            signers: {
              create: [expect.objectContaining({ email: user.email, orderIndex: 0 })],
            },
          }),
        }),
      );
      expect(queueMock.add).not.toHaveBeenCalled();
    });

    it('links the signer to the caller so the session is an identity, not a guest', async () => {
      const document = { id: 'doc-1', status: 'DRAFT', title: 'Contract', templateId: null };
      const signer = {
        id: 's-1',
        email: user.email,
        role: SignerRole.SIGNER,
        orderIndex: 0,
        status: SignerStatus.INVITED,
        token: 'sgn_self_one',
      };
      prismaMock.document.findFirst.mockResolvedValue(document);
      prismaMock.signingRequest.create.mockResolvedValue({ id: 'req-1', signers: [signer] });
      prismaMock.signingRequest.findUniqueOrThrow.mockResolvedValue({
        id: 'req-1',
        signers: [signer],
        document,
      });

      await service.selfSign(user, 'doc-1');

      expect(prismaMock.signer.update).toHaveBeenCalledWith({
        where: { id: 's-1' },
        data: { userId: user.id },
      });
      // A sender signing their own document is not a device handover, so the
      // trail must not claim one happened.
      expect(prismaMock.signatureEvent.create).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ type: SignatureEventType.HANDED_OVER }),
        }),
      );
    });

    it('refuses when the caller has no active tenant', async () => {
      const tenantless = { ...user, org: undefined };
      await expect(service.selfSign(tenantless, 'doc-1')).rejects.toThrow('No active tenant');
    });

    it('collects the chosen template’s placements instead of signing a blank page', async () => {
      primeRequest({ id: 'doc-1', status: 'DRAFT', title: 'Contract', templateId: null });
      prismaMock.template.findFirst.mockResolvedValue({ id: 'tpl-1' });
      prismaMock.templateField.findMany.mockResolvedValue([placement()]);
      prismaMock.requestField.createMany.mockResolvedValue({ count: 1 });
      prismaMock.requestField.count.mockResolvedValue(1);

      const result = await service.selfSign(user, 'doc-1', 'tpl-1');

      // The placement is copied onto the request and bound to the caller's own
      // signer row, so the room opens with it and the value lands in evidence.
      expect(prismaMock.templateField.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { templateId: 'tpl-1' } }),
      );
      expect(prismaMock.requestField.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            requestId: 'req-1',
            signerId: 's-1',
            type: FieldType.NAME,
            key: 'full_name',
            isRequired: true,
          }),
        ],
      });
      expect(result.fieldsPlaced).toBe(1);
      // The document is relinked, so a later send from it collects the same fields.
      expect(prismaMock.document.update).toHaveBeenCalledWith({
        where: { id: 'doc-1' },
        data: { status: DocumentStatus.AWAITING_SIGNATURE, templateId: 'tpl-1' },
      });
    });

    it('uses the document’s own template link when no template is named', async () => {
      primeRequest({ id: 'doc-1', status: 'DRAFT', title: 'Contract', templateId: 'tpl-9' });
      prismaMock.templateField.findMany.mockResolvedValue([
        placement({ templateId: 'tpl-9', assigneeOrder: 0 }),
      ]);
      prismaMock.requestField.count.mockResolvedValue(1);

      const result = await service.selfSign(user, 'doc-1');

      expect(prismaMock.templateField.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { templateId: 'tpl-9' } }),
      );
      expect(result.fieldsPlaced).toBe(1);
      // Nothing to relink and nothing to look up: the document already names it.
      expect(prismaMock.template.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.document.update).toHaveBeenCalledWith({
        where: { id: 'doc-1' },
        data: { status: DocumentStatus.AWAITING_SIGNATURE },
      });
    });

    it('refuses a template outside the caller’s organization', async () => {
      primeRequest({ id: 'doc-1', status: 'DRAFT', title: 'Contract', templateId: null });

      await expect(service.selfSign(user, 'doc-1', 'tpl-other')).rejects.toThrow(
        'Template not found',
      );
      expect(prismaMock.template.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'tpl-other', organizationId: 'org-1' } }),
      );
      // Refused before anything exists, so no orphan request is left behind.
      expect(prismaMock.signingRequest.create).not.toHaveBeenCalled();
      expect(prismaMock.requestField.createMany).not.toHaveBeenCalled();
    });

    it('refuses a template whose fields belong to a signer the request does not have', async () => {
      primeRequest({ id: 'doc-1', status: 'DRAFT', title: 'Contract', templateId: null });
      prismaMock.template.findFirst.mockResolvedValue({ id: 'tpl-1' });
      prismaMock.templateField.findMany.mockResolvedValue([
        placement({ id: 'tf-2', name: 'Notary', assigneeOrder: 1 }),
      ]);

      await expect(service.selfSign(user, 'doc-1', 'tpl-1')).rejects.toThrow(
        'assigned to signer 2, but this request has 1 signer(s)',
      );
      expect(prismaMock.signingRequest.create).not.toHaveBeenCalled();
    });
  });

  describe('placed fields reaching a signer (issue #81)', () => {
    const templateField = (over: Record<string, unknown> = {}) => ({
      id: 'tf-1',
      templateId: 'tpl-1',
      type: FieldType.NAME,
      name: 'Full name',
      key: 'full_name',
      isRequired: true,
      pageNumber: 1,
      assigneeOrder: 0,
      x: 10,
      y: 60,
      width: 30,
      height: 6,
      options: null,
      createdAt: new Date('2026-09-01T00:00:00Z'),
      ...over,
    });

    const documentRow = { id: 'doc-1', status: 'DRAFT', title: 'Contract', templateId: 'tpl-1' };

    const requestRow = {
      id: 'req-1',
      organizationId: 'org-1',
      documentId: 'doc-1',
      status: 'AWAITING_SIGNATURE',
      mode: 'SEQUENTIAL',
      signers: [
        { id: 's-1', email: 'a@x.io', role: SignerRole.SIGNER, orderIndex: 0, status: 'INVITED' },
        { id: 's-2', email: 'b@x.io', role: SignerRole.SIGNER, orderIndex: 1, status: 'PENDING' },
      ],
      document: documentRow,
    };

    const signingSigner = (over: Record<string, unknown> = {}) => ({
      id: 's-1',
      requestId: 'req-1',
      email: 'a@x.io',
      role: SignerRole.SIGNER,
      status: SignerStatus.VIEWED,
      orderIndex: 0,
      authMethod: null,
      userId: null,
      token: 'sgn_token_one',
      request: {
        status: DocumentStatus.AWAITING_SIGNATURE,
        documentId: 'doc-1',
        mode: SigningMode.PARALLEL,
        organizationId: 'org-1',
        deadline: null,
        document: {
          id: 'doc-1',
          title: 'Contract',
          fileName: 'contract.pdf',
          fileKey: 'org-1/documents/doc-1.pdf',
        },
      },
      ...over,
    });

    const primeSign = () => {
      prismaMock.signer.findUnique.mockResolvedValue(signingSigner());
      prismaMock.document.findUniqueOrThrow.mockResolvedValue({
        id: 'doc-1',
        fileKey: 'org-1/documents/doc-1.pdf',
      });
      prismaMock.signature.create.mockResolvedValue({
        id: 'sig-1',
        type: 'TYPED',
        certificateSerial: null,
        certificateId: null,
      });
      prismaMock.signingRequest.findUnique.mockResolvedValue({
        id: 'req-1',
        documentId: 'doc-1',
        signers: [],
      });
    };

    const placementRow = (over: Record<string, unknown> = {}) => ({
      id: 'rf-1',
      requestId: 'req-1',
      signerId: 's-1',
      type: FieldType.NAME,
      name: 'Full name',
      key: 'full_name',
      isRequired: true,
      pageNumber: 1,
      ...over,
    });

    it('copies a template\u2019s placements onto the request, binding each to its signer', async () => {
      prismaMock.signingRequest.create.mockResolvedValue(requestRow);
      prismaMock.signingRequest.findUniqueOrThrow.mockResolvedValue(requestRow);
      prismaMock.document.findFirst.mockResolvedValue(documentRow);
      prismaMock.templateField.findMany.mockResolvedValue([
        templateField(),
        templateField({
          id: 'tf-2',
          type: FieldType.DATE,
          name: 'Date',
          key: 'date',
          assigneeOrder: 1,
        }),
      ]);

      await service.createRequest(user, {
        documentId: 'doc-1',
        signers: [
          { email: 'a@x.io', orderIndex: 0 },
          { email: 'b@x.io', orderIndex: 1 },
        ],
      });

      expect(prismaMock.requestField.createMany).toHaveBeenCalledTimes(1);
      const data = prismaMock.requestField.createMany.mock.calls[0][0].data;
      expect(data).toHaveLength(2);
      // The binding is the whole point: placement -> concrete signer row, in the
      // order the sender chose, not by matching on email or position later.
      expect(data[0]).toEqual(
        expect.objectContaining({ requestId: 'req-1', signerId: 's-1', key: 'full_name' }),
      );
      expect(data[1]).toEqual(
        expect.objectContaining({ requestId: 'req-1', signerId: 's-2', key: 'date' }),
      );
    });

    it('refuses a placement aimed at a signer the request does not have', async () => {
      prismaMock.document.findFirst.mockResolvedValue(documentRow);
      prismaMock.templateField.findMany.mockResolvedValue([
        templateField({ id: 'tf-9', name: 'Notary', assigneeOrder: 2 }),
      ]);

      await expect(
        service.createRequest(user, {
          documentId: 'doc-1',
          signers: [{ email: 'a@x.io', orderIndex: 0 }],
        }),
      ).rejects.toThrow('assigned to signer 3');
      expect(prismaMock.signingRequest.create).not.toHaveBeenCalled();
    });

    it('refuses an attachment placement, which a signing room cannot collect', async () => {
      prismaMock.document.findFirst.mockResolvedValue(documentRow);
      prismaMock.templateField.findMany.mockResolvedValue([
        templateField({ id: 'tf-3', type: FieldType.ATTACHMENT, name: 'ID scan', key: 'id_scan' }),
      ]);

      await expect(
        service.createRequest(user, {
          documentId: 'doc-1',
          signers: [{ email: 'a@x.io', orderIndex: 0 }],
        }),
      ).rejects.toThrow('cannot collect yet');
    });

    it('gives a signer only their own placements in the public session', async () => {
      prismaMock.signer.findUnique.mockResolvedValue(signingSigner());
      prismaMock.requestField.findMany.mockResolvedValue([placementRow()]);

      const session = await service.publicSession('sgn_token_one', {});

      expect(prismaMock.requestField.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { requestId: 'req-1', signerId: 's-1' } }),
      );
      expect(session.requestedFields).toEqual([placementRow()]);
    });

    it('refuses a signature while a required placed field is blank', async () => {
      primeSign();
      prismaMock.requestField.findMany.mockResolvedValue([placementRow()]);

      await expect(
        service.sign(
          'sgn_token_one',
          { type: 'TYPED', consent: true },
          { ipAddress: '10.0.0.9', userAgent: 'tablet' },
        ),
      ).rejects.toThrow('Complete the required field(s) first: Full name');
      expect(prismaMock.signature.create).not.toHaveBeenCalled();
      expect(prismaMock.requestField.update).not.toHaveBeenCalled();
    });

    it('refuses a value for a field that is not this signer\u2019s', async () => {
      primeSign();
      prismaMock.requestField.findMany.mockResolvedValue([placementRow({ isRequired: false })]);

      await expect(
        service.sign(
          'sgn_token_one',
          { type: 'TYPED', consent: true, fields: [{ id: 'rf-someone-else', value: 'x' }] },
          { ipAddress: '10.0.0.9', userAgent: 'tablet' },
        ),
      ).rejects.toThrow('Unknown field(s) for this signer');
    });

    it('records the values the signer supplied and counts them in the trail', async () => {
      primeSign();
      prismaMock.requestField.findMany.mockResolvedValue([
        placementRow(),
        placementRow({
          id: 'rf-2',
          type: FieldType.CHECKBOX,
          name: 'I agree',
          key: 'agree',
          isRequired: true,
        }),
      ]);

      await service.sign(
        'sgn_token_one',
        {
          type: 'TYPED',
          consent: true,
          fields: [
            { id: 'rf-1', value: 'Ada Lovelace' },
            { id: 'rf-2', value: true },
          ],
        },
        { ipAddress: '10.0.0.9', userAgent: 'tablet' },
      );

      expect(prismaMock.requestField.update).toHaveBeenCalledTimes(2);
      expect(prismaMock.requestField.update).toHaveBeenCalledWith({
        where: { id: 'rf-1' },
        data: { value: 'Ada Lovelace', filledAt: expect.any(Date) },
      });
      // A checkbox stays a boolean in the evidence rather than flattening to a
      // string that a reader has to re-interpret.
      expect(prismaMock.requestField.update).toHaveBeenCalledWith({
        where: { id: 'rf-2' },
        data: { value: true, filledAt: expect.any(Date) },
      });
      expect(prismaMock.signatureEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ fieldsCaptured: 2 }),
        }),
      });
    });
  });

  describe('evidenceReport', () => {
    it('carries the header and per-signer fields the old certificate drew (#84)', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue({
        id: 'req-1',
        organizationId: 'org-1',
        mode: SigningMode.SEQUENTIAL,
        status: DocumentStatus.COMPLETED,
        createdAt: new Date('2026-09-01T00:00:00Z'),
        completedAt: new Date('2026-09-02T00:00:00Z'),
        documentId: 'doc-1',
        document: {
          id: 'doc-1',
          title: 'NDA',
          fileName: 'nda.pdf',
          checksumSha256: 'abc123',
        },
        createdBy: { displayName: 'Dana Originator', email: 'dana@signara.local' },
        signers: [
          {
            id: 'sgn-1',
            email: 'ada@signara.local',
            name: 'Ada',
            role: SignerRole.SIGNER,
            status: SignerStatus.SIGNED,
            viewedAt: new Date('2026-09-01T10:00:00Z'),
            signedAt: new Date('2026-09-01T11:00:00Z'),
            authMethod: 'EMAIL_OTP',
            signatures: [
              { id: 'sig-1', ipAddress: '203.0.113.5', signedAt: new Date('2026-09-01T11:00:00Z') },
            ],
          },
          // A CC is not a signer and must not be counted.
          {
            id: 'sgn-2',
            email: 'cc@signara.local',
            name: 'CC',
            role: SignerRole.CC,
            signatures: [],
          },
        ],
        events: [],
        fields: [],
      });

      const report = await service.evidenceReport(user, 'req-1');

      expect(report.summary).toMatchObject({
        completedAt: new Date('2026-09-02T00:00:00Z'),
        signerCount: 1,
        originator: { name: 'Dana Originator', email: 'dana@signara.local' },
        documentHash: 'abc123',
      });
      // "Viewed on" — the field the old page showed and the report used to drop.
      expect(report.envelope.signers[0]).toMatchObject({
        viewedAt: new Date('2026-09-01T10:00:00Z'),
        signedAt: new Date('2026-09-01T11:00:00Z'),
        authMethod: 'EMAIL_OTP',
      });
      expect(report.envelope.signers[0].signatures[0]).toMatchObject({
        ipAddress: '203.0.113.5',
      });
    });
  });

  describe('tamper-evident evidence', () => {
    const createdAt = new Date('2026-09-01T10:00:00.000Z');
    const chainEvent = (metadata: Record<string, unknown>, rowHash: string) => ({
      id: 'ev-1',
      requestId: 'req-1',
      signerId: 'sgn-1',
      type: 'CREATED',
      metadata,
      ipAddress: null,
      userAgent: null,
      createdAt,
      sequence: 1,
      prevHash: null,
      rowHash,
    });
    const completedRequest = (events: unknown[], over: Record<string, unknown> = {}) => ({
      id: 'req-1',
      organizationId: 'org-1',
      mode: SigningMode.SEQUENTIAL,
      status: DocumentStatus.COMPLETED,
      createdAt,
      completedAt: createdAt,
      finalizedAt: createdAt,
      sealedPdfKey: 'org-1/signed/req-1.pdf',
      sealedPdfSha256: 'a'.repeat(64),
      evidenceSha256: 'b'.repeat(64),
      certificatePdfKey: 'org-1/certificates/req-1.pdf',
      documentId: 'doc-1',
      document: { id: 'doc-1', title: 'NDA', fileName: 'nda.pdf', checksumSha256: 'abc123' },
      createdBy: null,
      signers: [],
      events,
      fields: [],
      ...over,
    });

    it('reports an intact hash chain, its fingerprint and sealed artifacts', async () => {
      const metadata = { createdBy: 'dana@signara.local' };
      const rowHash = computeEventRowHash(null, {
        id: 'ev-1',
        requestId: 'req-1',
        signerId: 'sgn-1',
        type: 'CREATED',
        metadata,
        ipAddress: null,
        userAgent: null,
        createdAt: createdAt.toISOString(),
        sequence: 1,
      });
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        completedRequest([chainEvent(metadata, rowHash)]),
      );

      const report = await service.evidenceReport(user, 'req-1');
      const integrity = report.auditIntegrity as {
        ok: boolean;
        chainedEvents: number;
        legacyEvents: number;
        headHash: string | null;
        fingerprint?: string;
      };

      expect(integrity).toMatchObject({
        algorithm: 'SHA-256',
        ok: true,
        chainedEvents: 1,
        legacyEvents: 0,
        headHash: rowHash,
      });
      expect(integrity.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(report.artifacts).toMatchObject({
        ready: true,
        signedCopy: 'sealed',
        certificate: 'sealed',
      });
      expect(report.auditTrail[0]).toMatchObject({ sequence: 1, prevHash: null, rowHash });
    });

    it('flags the first row whose metadata no longer matches its hash', async () => {
      const rowHash = computeEventRowHash(null, {
        id: 'ev-1',
        requestId: 'req-1',
        signerId: 'sgn-1',
        type: 'CREATED',
        metadata: { createdBy: 'original@signara.local' },
        ipAddress: null,
        userAgent: null,
        createdAt: createdAt.toISOString(),
        sequence: 1,
      });
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        completedRequest([chainEvent({ createdBy: 'edited@signara.local' }, rowHash)]),
      );

      const report = await service.evidenceReport(user, 'req-1');
      expect(report.auditIntegrity).toMatchObject({
        algorithm: 'SHA-256',
        ok: false,
        reason: 'broken_link',
        chainedEvents: 1,
        legacyEvents: 0,
        brokenAtSequence: 1,
      });
    });

    it('flags a valid but shortened chain that no longer matches the sealed anchor', async () => {
      const rowHash = computeEventRowHash(null, {
        id: 'ev-1',
        requestId: 'req-1',
        signerId: 'sgn-1',
        type: 'CREATED',
        metadata: { createdBy: 'dana@signara.local' },
        ipAddress: null,
        userAgent: null,
        createdAt: createdAt.toISOString(),
        sequence: 1,
      });
      prismaMock.signingRequest.findFirst.mockResolvedValue(
        completedRequest([chainEvent({ createdBy: 'dana@signara.local' }, rowHash)], {
          auditHeadHash: '0'.repeat(64),
          auditFingerprint: '1'.repeat(64),
          auditEventCount: 2,
        }),
      );

      const report = await service.evidenceReport(user, 'req-1');
      expect(report.auditIntegrity).toMatchObject({
        algorithm: 'SHA-256',
        ok: false,
        reason: 'anchor_mismatch',
        chainedEvents: 1,
        legacyEvents: 0,
      });
    });
  });

  describe('signer identity checks and consent', () => {
    const checkRow = (over: Record<string, unknown> = {}) => ({
      signerId: 's-1',
      accessCodeHash: null,
      accessCodeAttempts: 0,
      accessCodeLockedUntil: null,
      requireEmailCode: false,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      emailCodeAttempts: 0,
      emailCodeSentAt: null,
      verifiedAt: null,
      verifiedMethod: null,
      ...over,
    });
    const signerWithCheck = (check: Record<string, unknown> | null) => ({
      id: 's-1',
      requestId: 'req-1',
      email: 'a@x.io',
      name: 'Ada',
      role: SignerRole.SIGNER,
      status: SignerStatus.VIEWED,
      orderIndex: 0,
      authMethod: null,
      userId: null,
      token: 'sgn_token_one',
      check,
      request: {
        status: DocumentStatus.AWAITING_SIGNATURE,
        documentId: 'doc-1',
        mode: SigningMode.PARALLEL,
        organizationId: 'org-1',
        deadline: null,
        title: 'Contract',
        message: null,
        document: {
          id: 'doc-1',
          title: 'Contract',
          fileName: 'contract.pdf',
          fileKey: 'org-1/documents/doc-1.pdf',
        },
      },
    });
    const localSigningSigner = (over: Record<string, unknown> = {}) => ({
      id: 's-1',
      requestId: 'req-1',
      email: 'a@x.io',
      role: SignerRole.SIGNER,
      status: SignerStatus.VIEWED,
      orderIndex: 0,
      authMethod: null,
      userId: null,
      token: 'sgn_token_one',
      check: null,
      request: {
        status: DocumentStatus.AWAITING_SIGNATURE,
        documentId: 'doc-1',
        mode: SigningMode.PARALLEL,
        organizationId: 'org-1',
        deadline: null,
        document: {
          id: 'doc-1',
          title: 'Contract',
          fileName: 'contract.pdf',
          fileKey: 'org-1/documents/doc-1.pdf',
        },
      },
      ...over,
    });
    const primeLocalSign = () => {
      prismaMock.signer.findUnique.mockResolvedValue(localSigningSigner());
      prismaMock.document.findUniqueOrThrow.mockResolvedValue({
        id: 'doc-1',
        fileKey: 'org-1/documents/doc-1.pdf',
      });
      prismaMock.signature.create.mockResolvedValue({
        id: 'sig-1',
        type: 'TYPED',
        certificateSerial: null,
        certificateId: null,
      });
      prismaMock.signingRequest.findUnique.mockResolvedValue({
        id: 'req-1',
        documentId: 'doc-1',
        signers: [],
      });
    };

    it('withholds the document and signing until a required check is passed', async () => {
      prismaMock.signer.findUnique.mockResolvedValue(
        signerWithCheck(checkRow({ accessCodeHash: 'scrypt$salt$hash' })),
      );

      const session = await service.publicSession('sgn_token_one', {});

      expect(session.document.downloadUrl).toBeNull();
      expect(session.allowsSigning).toBe(false);
      expect(session.requestedFields).toEqual([]);
      expect(session.verification).toMatchObject({ required: ['access_code'], verified: false });
      expect(prismaMock.signer.update).not.toHaveBeenCalled();
      expect(prismaMock.signatureEvent.create).not.toHaveBeenCalled();
    });

    it('never gates a carbon-copy recipient behind signer checks', async () => {
      prismaMock.signer.findUnique.mockResolvedValue({
        ...signerWithCheck(checkRow({ accessCodeHash: 'scrypt$salt$hash' })),
        role: SignerRole.CC,
      });

      const session = await service.publicSession('sgn_token_one', {});

      expect(session.verification).toMatchObject({ required: [], satisfied: [], verified: true });
      expect(session.document.downloadUrl).toBe('https://minio.test/document.pdf');
    });

    it('opens the session once the required check is satisfied', async () => {
      prismaMock.signer.findUnique.mockResolvedValue(
        signerWithCheck(
          checkRow({
            accessCodeHash: 'scrypt$salt$hash',
            verifiedMethod: 'access_code',
            verifiedAt: new Date(),
          }),
        ),
      );

      const session = await service.publicSession('sgn_token_one', {});

      expect(session.allowsSigning).toBe(true);
      expect(session.document.downloadUrl).toBe('https://minio.test/document.pdf');
      expect(session.verification).toMatchObject({ required: ['access_code'], verified: true });
    });

    it('refuses a signature from a signer who has not passed the checks', async () => {
      primeLocalSign();
      prismaMock.signer.findUnique.mockResolvedValue(
        localSigningSigner({ check: checkRow({ requireEmailCode: true }) }),
      );

      await expect(
        service.sign('sgn_token_one', { type: 'TYPED', consent: true }, { ipAddress: '10.0.0.9' }),
      ).rejects.toThrow('Verify your identity before signing');
      expect(prismaMock.signature.create).not.toHaveBeenCalled();
    });

    it('refuses a signature without ESIGN/UETA consent', async () => {
      primeLocalSign();

      await expect(
        service.sign('sgn_token_one', { type: 'TYPED' }, { ipAddress: '10.0.0.9' }),
      ).rejects.toThrow('Confirm your consent');
      expect(prismaMock.signature.create).not.toHaveBeenCalled();
    });

    it('checks an access code, counts failures and records VERIFIED on success', async () => {
      configValues['auth.jwtAccessSecret'] = 'test-secret';
      prismaMock.signer.findUnique.mockResolvedValue(
        signerWithCheck(checkRow({ accessCodeHash: hashAccessCode('AB12-CD') })),
      );

      await expect(service.verifyAccessCode('sgn_token_one', 'WRONG1', {})).rejects.toThrow(
        'access code is not correct',
      );
      expect(prismaMock.signerCheck.update).toHaveBeenCalledWith({
        where: { signerId: 's-1' },
        data: { accessCodeAttempts: { increment: 1 } },
        select: { accessCodeAttempts: true },
      });
      prismaMock.signerCheck.update.mockClear();

      const result = await service.verifyAccessCode('sgn_token_one', 'ab12-cd', {
        ipAddress: '10.0.0.9',
      });

      expect(result).toEqual({ success: true, verified: true, methods: ['access_code'] });
      expect(prismaMock.signerCheck.update).toHaveBeenCalledWith({
        where: { signerId: 's-1' },
        data: expect.objectContaining({ verifiedMethod: 'access_code' }),
      });
      expect(prismaMock.signatureEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: SignatureEventType.VERIFIED,
          metadata: expect.objectContaining({ method: 'access_code' }),
        }),
      });
    });

    it('locks the access code on the fifth wrong attempt regardless of prior state', async () => {
      prismaMock.signer.findUnique.mockResolvedValue(
        signerWithCheck(checkRow({ accessCodeHash: hashAccessCode('AB12-CD') })),
      );
      prismaMock.signerCheck.update
        .mockResolvedValueOnce({ accessCodeAttempts: 5 })
        .mockResolvedValueOnce({});

      await expect(service.verifyAccessCode('sgn_token_one', 'WRONG1', {})).rejects.toThrow(
        'try again in 15 minutes',
      );

      expect(prismaMock.signerCheck.update).toHaveBeenLastCalledWith({
        where: { signerId: 's-1' },
        data: expect.objectContaining({
          accessCodeAttempts: 0,
          accessCodeLockedUntil: expect.any(Date),
        }),
      });
      expect(prismaMock.signatureEvent.create).not.toHaveBeenCalled();
    });

    it('emails a one-time code, throttles resends and verifies the code', async () => {
      configValues['auth.jwtAccessSecret'] = 'test-secret';
      prismaMock.signer.findUnique.mockResolvedValue(
        signerWithCheck(checkRow({ requireEmailCode: true })),
      );

      const sent = await service.requestEmailCode('sgn_token_one');

      expect(sent).toMatchObject({ sent: true, resendAfterSeconds: 60 });
      expect(mailerMock.sendSignerCodeMail).toHaveBeenCalledWith(
        expect.objectContaining({
          signerEmail: 'a@x.io',
          documentTitle: 'Contract',
          code: expect.stringMatching(/^\d{6}$/),
        }),
      );
      const code = mailerMock.sendSignerCodeMail.mock.calls[0][0].code as string;
      const storedHash = hashEmailCode(code, 'test-secret');
      prismaMock.signerCheck.update.mockClear();
      prismaMock.signatureEvent.create.mockClear();

      prismaMock.signer.findUnique.mockResolvedValue(
        signerWithCheck(
          checkRow({
            requireEmailCode: true,
            emailCodeHash: storedHash,
            emailCodeSentAt: new Date(),
            emailCodeExpiresAt: new Date(Date.now() + 600_000),
          }),
        ),
      );
      await expect(service.requestEmailCode('sgn_token_one')).rejects.toThrow(
        'before requesting another code',
      );

      const wrong = code === '000000' ? '111111' : '000000';
      await expect(service.verifyEmailCode('sgn_token_one', wrong, {})).rejects.toThrow(
        'not correct',
      );
      const verified = await service.verifyEmailCode('sgn_token_one', code, {
        ipAddress: '10.0.0.9',
      });

      expect(verified).toEqual({ success: true, verified: true, methods: ['email_code'] });
      expect(prismaMock.signatureEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: SignatureEventType.VERIFIED,
          metadata: expect.objectContaining({ method: 'email_code' }),
        }),
      });
    });

    it('stores a drawn signature PNG in object storage and records consent', async () => {
      primeLocalSign();
      prismaMock.signer.findUnique.mockResolvedValue(localSigningSigner({ check: null }));
      const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        Buffer.from('drawn-signature'),
      ]);

      const result = await service.sign(
        'sgn_token_one',
        {
          type: 'DRAWN',
          consent: true,
          signatureData: `data:image/png;base64,${png.toString('base64')}`,
        },
        { ipAddress: '10.0.0.9' },
      );

      expect(result.success).toBe(true);
      const put = (minioMock as unknown as { put: jest.Mock }).put;
      expect(put).toHaveBeenCalledWith(
        expect.stringMatching(/^org-1\/signatures\/req-1\/.+\.png$/),
        png,
        'image/png',
        expect.stringMatching(/^[a-f0-9]{64}$/),
      );
      expect(prismaMock.signature.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: 'DRAWN',
          imageKey: expect.stringMatching(/^org-1\/signatures\/req-1\//),
        }),
      });
      expect(prismaMock.signer.update).toHaveBeenCalledWith({
        where: { id: 's-1' },
        data: expect.objectContaining({
          consentedAt: expect.any(Date),
          consentVersion: 'esign-v1',
        }),
      });
    });

    it('rejects a drawn signature that is not a PNG image', async () => {
      primeLocalSign();
      prismaMock.signer.findUnique.mockResolvedValue(localSigningSigner({ check: null }));

      await expect(
        service.sign(
          'sgn_token_one',
          { type: 'DRAWN', consent: true, signatureData: 'data:image/png;base64,aGVsbG8=' },
          {},
        ),
      ).rejects.toThrow('not a valid PNG');
      expect(prismaMock.signature.create).not.toHaveBeenCalled();
    });
  });

  describe('sender controls', () => {
    it('corrects a signer email, rotates the token, resets checks and records the change', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue({
        id: 'req-1',
        organizationId: 'org-1',
        status: DocumentStatus.AWAITING_SIGNATURE,
        mode: SigningMode.PARALLEL,
        signers: [
          {
            id: 's-1',
            email: 'old@x.io',
            name: 'Ada',
            role: SignerRole.SIGNER,
            status: SignerStatus.INVITED,
            orderIndex: 0,
            check: { signerId: 's-1', accessCodeHash: 'scrypt$a$b', requireEmailCode: false },
          },
        ],
      });
      prismaMock.signer.update.mockResolvedValue({
        id: 's-1',
        email: 'new@x.io',
        name: 'Ada',
        role: SignerRole.SIGNER,
        status: SignerStatus.INVITED,
        orderIndex: 0,
      });

      const result = await service.correctSigner(user, 'req-1', 's-1', { email: 'New@X.io' });

      expect(result).toMatchObject({
        success: true,
        changed: true,
        signer: { email: 'new@x.io' },
      });
      expect(prismaMock.signer.update).toHaveBeenCalledWith({
        where: { id: 's-1' },
        data: expect.objectContaining({
          email: 'new@x.io',
          token: expect.stringMatching(/^sgn_/),
          status: SignerStatus.INVITED,
        }),
      });
      expect(prismaMock.signerCheck.update).toHaveBeenCalledWith({
        where: { signerId: 's-1' },
        data: expect.objectContaining({
          verifiedAt: null,
          verifiedMethod: null,
          accessCodeAttempts: 0,
          accessCodeLockedUntil: null,
        }),
      });
      expect(queueMock.add).toHaveBeenCalledWith(
        'send-signing-invite',
        expect.objectContaining({ requestId: 'req-1', signerId: 's-1' }),
        expect.anything(),
      );
      expect(prismaMock.signatureEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: SignatureEventType.SIGNER_CORRECTED,
          metadata: expect.objectContaining({ previousEmail: 'old@x.io', email: 'new@x.io' }),
        }),
      });
    });

    it('refuses to correct a signer to an email already on the request', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue({
        id: 'req-1',
        organizationId: 'org-1',
        status: DocumentStatus.AWAITING_SIGNATURE,
        mode: SigningMode.PARALLEL,
        signers: [
          {
            id: 's-1',
            email: 'old@x.io',
            name: 'Ada',
            role: 'SIGNER',
            status: SignerStatus.INVITED,
            orderIndex: 0,
            check: null,
          },
          {
            id: 's-2',
            email: 'taken@x.io',
            name: 'Bob',
            role: 'SIGNER',
            status: SignerStatus.INVITED,
            orderIndex: 1,
            check: null,
          },
        ],
      });

      await expect(
        service.correctSigner(user, 'req-1', 's-1', { email: 'taken@x.io' }),
      ).rejects.toThrow('already uses that email');
      expect(prismaMock.signer.update).not.toHaveBeenCalled();
    });

    it('copies a request into a fresh one with cleared field values and fresh invitations', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue({
        id: 'req-1',
        organizationId: 'org-1',
        status: DocumentStatus.COMPLETED,
        documentId: 'doc-1',
        title: 'Contract',
        message: 'Please sign',
        mode: SigningMode.SEQUENTIAL,
        deadline: null,
        document: { id: 'doc-1', title: 'Contract' },
        signers: [
          {
            id: 's-1',
            email: 'a@x.io',
            name: 'A',
            role: SignerRole.SIGNER,
            orderIndex: 0,
            check: null,
          },
          {
            id: 's-2',
            email: 'b@x.io',
            name: 'B',
            role: SignerRole.SIGNER,
            orderIndex: 1,
            check: { accessCodeHash: 'scrypt$a$b', requireEmailCode: true },
          },
          {
            id: 's-3',
            email: 'cc@x.io',
            name: 'Copy',
            role: SignerRole.CC,
            orderIndex: 2,
            check: { accessCodeHash: 'scrypt$c$d', requireEmailCode: true },
          },
        ],
        fields: [
          {
            id: 'f-1',
            requestId: 'req-1',
            signerId: 's-1',
            type: FieldType.NAME,
            name: 'Name',
            key: 'name',
            isRequired: true,
            pageNumber: 1,
            x: 1,
            y: 2,
            width: 3,
            height: 4,
            options: null,
            value: 'Ada',
            filledAt: new Date(),
            createdAt: new Date(),
          },
        ],
      });
      prismaMock.signingRequest.create.mockResolvedValue({
        id: 'req-2',
        signers: [
          { id: 'n-1', orderIndex: 0, status: SignerStatus.INVITED },
          { id: 'n-2', orderIndex: 1, status: SignerStatus.PENDING },
          { id: 'n-3', orderIndex: 2, status: SignerStatus.PENDING },
        ],
      });
      prismaMock.signingRequest.findUniqueOrThrow.mockResolvedValue({ id: 'req-2', signers: [] });
      prismaMock.signingRequest.findUnique.mockResolvedValue({ organizationId: 'org-1' });

      const result = await service.copyRequest(user, 'req-1');

      expect(result.id).toBe('req-2');
      const created = prismaMock.signingRequest.create.mock.calls[0][0].data;
      expect(created).toMatchObject({
        organizationId: 'org-1',
        documentId: 'doc-1',
        title: 'Contract',
        mode: SigningMode.SEQUENTIAL,
        status: DocumentStatus.AWAITING_SIGNATURE,
      });
      expect(created.signers.create[0]).toMatchObject({
        email: 'a@x.io',
        status: SignerStatus.INVITED,
        token: expect.stringMatching(/^sgn_/),
      });
      expect(created.signers.create[0].token).not.toBe('sgn_token_one');
      expect(created.signers.create[1]).toMatchObject({
        email: 'b@x.io',
        status: SignerStatus.PENDING,
        check: { create: { accessCodeHash: 'scrypt$a$b', requireEmailCode: true } },
      });
      // Carbon-copy recipients never sign, so their copied check is dropped.
      expect(created.signers.create[2]).toMatchObject({ email: 'cc@x.io', role: SignerRole.CC });
      expect(created.signers.create[2].check).toBeUndefined();
      expect(prismaMock.requestField.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ requestId: 'req-2', signerId: 'n-1' })],
      });
      expect(prismaMock.requestField.createMany.mock.calls[0][0].data[0]).not.toHaveProperty(
        'value',
      );
      expect(prismaMock.document.update).toHaveBeenCalledWith({
        where: { id: 'doc-1' },
        data: { status: DocumentStatus.AWAITING_SIGNATURE },
      });
      expect(queueMock.add).toHaveBeenCalledWith(
        'send-signing-invite',
        expect.objectContaining({ requestId: 'req-2', signerId: 'n-1' }),
        expect.anything(),
      );
      expect(prismaMock.signatureEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: SignatureEventType.CREATED,
          metadata: expect.objectContaining({ copiedFrom: 'req-1', fieldsPlaced: 1 }),
        }),
      });
    });

    it('finalizes a completed request and refuses an active one', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValueOnce({
        id: 'req-1',
        status: DocumentStatus.COMPLETED,
      });
      const result = await service.finalize(user, 'req-1');
      expect(result).toMatchObject({ success: true, sealedPdfSha256: 'sealed-sha' });
      expect(sealMock.finalizeRequest).toHaveBeenCalledWith('req-1');

      prismaMock.signingRequest.findFirst.mockResolvedValueOnce({
        id: 'req-2',
        status: DocumentStatus.AWAITING_SIGNATURE,
      });
      await expect(service.finalize(user, 'req-2')).rejects.toThrow(
        'Only a completed request can be sealed',
      );
    });

    it('returns a presigned URL for the sealed copy or certificate', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValue({
        id: 'req-1',
        title: 'Contract',
        sealedPdfKey: 'org-1/signed/req-1.pdf',
        sealedPdfSha256: 'a'.repeat(64),
        certificatePdfKey: 'org-1/certificates/req-1.pdf',
        evidenceSha256: 'b'.repeat(64),
        document: { title: 'Contract', fileName: 'contract.pdf' },
      });

      const signed = await service.downloadArtifact(user, 'req-1', 'signed');
      expect(signed).toEqual({
        url: 'https://minio.test/document.pdf',
        sha256: 'a'.repeat(64),
        fileName: 'Contract-signed.pdf',
      });
      const certificate = await service.downloadArtifact(user, 'req-1', 'certificate');
      expect(certificate).toEqual({
        url: 'https://minio.test/document.pdf',
        sha256: 'b'.repeat(64),
        fileName: 'Contract-certificate.pdf',
      });
    });

    it('deletes a completed request whose document is soft-deleted and audits it', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValueOnce({
        id: 'req-1',
        documentId: 'doc-1',
        status: DocumentStatus.COMPLETED,
        sealedPdfKey: 'org-1/signed/req-1.pdf',
        sealedPdfSha256: 'a'.repeat(64),
        certificatePdfKey: 'org-1/certificates/req-1.pdf',
        evidenceSha256: 'b'.repeat(64),
        auditHeadHash: 'c'.repeat(64),
        document: { deletedAt: new Date('2026-12-01T00:00:00Z') },
        _count: { signers: 1, signatures: 1, events: 5, fields: 0 },
      });
      prismaMock.signingRequest.delete.mockResolvedValue({});
      prismaMock.auditLog.create.mockResolvedValue({});

      const result = await service.deleteRequest(user, 'req-1');

      expect(result).toEqual({ success: true });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.signingRequest.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'req-1', organizationId: 'org-1' } }),
      );
      // Removing the request row cascades signers, signatures, events, fields
      // and workflow rules.
      expect(prismaMock.signingRequest.delete).toHaveBeenCalledWith({ where: { id: 'req-1' } });
      expect(prismaMock.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'org-1',
          actorUserId: 'u-1',
          actorEmail: 'owner@signara.local',
          action: 'SIGNING_REQUEST_DELETED',
          resourceType: 'signing_request',
          resourceId: 'req-1',
          outcome: 'SUCCESS',
          metadata: expect.objectContaining({
            documentId: 'doc-1',
            sealedPdfKey: 'org-1/signed/req-1.pdf',
            sealedPdfSha256: 'a'.repeat(64),
            certificatePdfKey: 'org-1/certificates/req-1.pdf',
            evidenceSha256: 'b'.repeat(64),
            auditHeadHash: 'c'.repeat(64),
            signers: 1,
            signatures: 1,
            events: 5,
            fields: 0,
          }),
        }),
      });
      // Sealed artifacts stay in object storage.
      expect(minioMock.delete).not.toHaveBeenCalled();
    });

    it('returns not found when a concurrent delete already removed the request', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValueOnce({
        id: 'req-1',
        documentId: 'doc-1',
        status: DocumentStatus.COMPLETED,
        sealedPdfKey: 'org-1/signed/req-1.pdf',
        sealedPdfSha256: 'a'.repeat(64),
        certificatePdfKey: 'org-1/certificates/req-1.pdf',
        evidenceSha256: 'b'.repeat(64),
        auditHeadHash: 'c'.repeat(64),
        document: { deletedAt: new Date('2026-12-01T00:00:00Z') },
        _count: { signers: 1, signatures: 1, events: 5, fields: 0 },
      });
      prismaMock.signingRequest.delete.mockRejectedValueOnce({ code: 'P2025' });

      await expect(service.deleteRequest(user, 'req-1')).rejects.toThrow(
        'Signing request not found',
      );
      expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    });

    it('does not report success when the audit row cannot be written', async () => {
      prismaMock.signingRequest.findFirst.mockResolvedValueOnce({
        id: 'req-1',
        documentId: 'doc-1',
        status: DocumentStatus.COMPLETED,
        sealedPdfKey: 'org-1/signed/req-1.pdf',
        sealedPdfSha256: 'a'.repeat(64),
        certificatePdfKey: 'org-1/certificates/req-1.pdf',
        evidenceSha256: 'b'.repeat(64),
        auditHeadHash: 'c'.repeat(64),
        document: { deletedAt: new Date('2026-12-01T00:00:00Z') },
        _count: { signers: 1, signatures: 1, events: 5, fields: 0 },
      });
      prismaMock.signingRequest.delete.mockResolvedValue({});
      prismaMock.auditLog.create.mockRejectedValueOnce(new Error('audit write failed'));

      await expect(service.deleteRequest(user, 'req-1')).rejects.toThrow('audit write failed');
    });

    it('refuses to delete an active request or one whose document is not soft-deleted', async () => {
      prismaMock.signingRequest.findFirst.mockReset();
      prismaMock.signingRequest.findFirst
        .mockResolvedValueOnce({
          id: 'req-1',
          documentId: 'doc-1',
          status: DocumentStatus.AWAITING_SIGNATURE,
          sealedPdfSha256: null,
          evidenceSha256: null,
          document: { deletedAt: new Date() },
          _count: { signers: 1, signatures: 0, events: 1, fields: 0 },
        })
        .mockResolvedValueOnce({
          id: 'req-2',
          documentId: 'doc-2',
          status: DocumentStatus.COMPLETED,
          sealedPdfSha256: 'a'.repeat(64),
          evidenceSha256: 'b'.repeat(64),
          document: { deletedAt: null },
          _count: { signers: 1, signatures: 1, events: 5, fields: 0 },
        })
        .mockResolvedValueOnce(null);

      await expect(service.deleteRequest(user, 'req-1')).rejects.toThrow(
        'Only a completed request can be deleted',
      );
      await expect(service.deleteRequest(user, 'req-2')).rejects.toThrow(
        'Soft-delete the document before deleting its signing request',
      );
      await expect(service.deleteRequest(user, 'req-3')).rejects.toThrow(
        'Signing request not found',
      );
      expect(prismaMock.signingRequest.delete).not.toHaveBeenCalled();
      expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
    });

    it('refuses to delete a signing request without an active tenant', async () => {
      await expect(service.deleteRequest({ ...user, org: undefined }, 'req-1')).rejects.toThrow(
        'No active tenant',
      );
      expect(prismaMock.signingRequest.findFirst).not.toHaveBeenCalled();
    });
  });
});

import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { computeEventRowHash } from '../signatures/audit-chain';
import { VerifyService } from './verify.service';

describe('VerifyService', () => {
  const prismaMock = {
    signingRequest: { findFirst: jest.fn() },
  };
  let service: VerifyService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [VerifyService, { provide: PrismaService, useValue: prismaMock }],
    }).compile();
    service = moduleRef.get(VerifyService);
  });

  it('matches nothing for a malformed hash without querying the database', async () => {
    expect(await service.verifyHash('not-a-hash')).toEqual({ match: false });
    expect(prismaMock.signingRequest.findFirst).not.toHaveBeenCalled();
  });

  it('matches a sealed signed copy and reports its intact audit chain', async () => {
    const hash = 'a'.repeat(64);
    const event = {
      id: 'ev-1',
      requestId: 'req-1',
      signerId: 's-1',
      type: 'SIGNED',
      metadata: { completed: true },
      ipAddress: null,
      userAgent: null,
      createdAt: new Date('2026-12-24T10:00:00.000Z'),
      sequence: 1,
      prevHash: null,
      rowHash: '',
    };
    const { prevHash: _prev, rowHash: _row, ...eventFields } = event;
    event.rowHash = computeEventRowHash(null, {
      ...eventFields,
      createdAt: event.createdAt.toISOString(),
    });
    prismaMock.signingRequest.findFirst.mockResolvedValue({
      id: 'req-1',
      title: 'NDA',
      sealedPdfSha256: hash,
      evidenceSha256: 'b'.repeat(64),
      status: 'COMPLETED',
      completedAt: new Date('2026-12-24T10:05:00.000Z'),
      document: { title: 'NDA', checksumSha256: 'c'.repeat(64) },
      signers: [{ role: 'SIGNER' }, { role: 'SIGNER' }, { role: 'CC' }],
      events: [event],
    });

    const result = await service.verifyHash(hash.toUpperCase());
    expect(result).toMatchObject({
      match: true,
      fileKind: 'signed-document',
      requestId: 'req-1',
      title: 'NDA',
      signerCount: 2,
      auditChain: { ok: true, chainedEvents: 1, headHash: event.rowHash },
    });
    expect(prismaMock.signingRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ sealedPdfSha256: hash }, { evidenceSha256: hash }] },
      }),
    );
  });

  it('labels an audit certificate and surfaces a broken chain', async () => {
    const hash = 'd'.repeat(64);
    prismaMock.signingRequest.findFirst.mockResolvedValue({
      id: 'req-2',
      title: null,
      sealedPdfSha256: 'e'.repeat(64),
      evidenceSha256: hash,
      status: 'COMPLETED',
      completedAt: new Date(),
      document: { title: 'Contract', checksumSha256: 'f'.repeat(64) },
      signers: [{ role: 'SIGNER' }],
      events: [
        {
          id: 'ev-1',
          requestId: 'req-2',
          signerId: null,
          type: 'CREATED',
          metadata: {},
          ipAddress: null,
          userAgent: null,
          createdAt: new Date(),
          sequence: 1,
          prevHash: null,
          rowHash: 'tampered',
        },
      ],
    });

    const result = await service.verifyHash(hash);
    expect(result).toMatchObject({
      match: true,
      fileKind: 'certificate',
      title: 'Contract',
      auditChain: { ok: false, chainedEvents: 1 },
    });
  });

  it('fails the chain when the events no longer match the anchor sealed earlier', async () => {
    const hash = 'f'.repeat(64);
    const event = {
      id: 'ev-1',
      requestId: 'req-3',
      signerId: null,
      type: 'CREATED',
      metadata: { by: 'sender' },
      ipAddress: null,
      userAgent: null,
      createdAt: new Date('2026-12-24T10:00:00.000Z'),
      sequence: 1,
      prevHash: null,
      rowHash: '',
    };
    const { prevHash: _prev, rowHash: _row, ...fields } = event;
    event.rowHash = computeEventRowHash(null, {
      ...fields,
      createdAt: event.createdAt.toISOString(),
    });
    prismaMock.signingRequest.findFirst.mockResolvedValue({
      id: 'req-3',
      title: 'NDA',
      sealedPdfSha256: hash,
      evidenceSha256: null,
      status: 'COMPLETED',
      completedAt: new Date(),
      auditHeadHash: '0'.repeat(64),
      auditFingerprint: '1'.repeat(64),
      auditEventCount: 2,
      document: { title: 'NDA', checksumSha256: 'c'.repeat(64) },
      signers: [{ role: 'SIGNER' }],
      events: [event],
    });

    const result = await service.verifyHash(hash);
    expect(result).toMatchObject({
      match: true,
      auditChain: { ok: false, chainedEvents: 1, headHash: null },
    });
  });

  it('reports no match for an unknown hash', async () => {
    prismaMock.signingRequest.findFirst.mockResolvedValue(null);
    expect(await service.verifyHash('1'.repeat(64))).toEqual({ match: false });
  });
});

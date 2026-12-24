import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditChainRow, verifyEventChain } from '../signatures/audit-chain';

export type VerifyResult =
  | { match: false }
  | {
      match: true;
      fileKind: 'signed-document' | 'certificate';
      requestId: string;
      title: string;
      status: string;
      completedAt: Date | null;
      documentSha256: string | null;
      signerCount: number;
      auditChain: {
        ok: boolean;
        chainedEvents: number;
        headHash: string | null;
      };
    };

/**
 * Public verification: someone holding a finished PDF or audit certificate can
 * hash the file and ask this service whether Signara produced that exact file.
 *
 * The lookup is keyed on the SHA-256 of the sealed artifacts saved when the
 * request completed. A match therefore means the file is byte-for-byte the one
 * this deployment sealed; a changed file hashes differently and does not match.
 * The response names only what the sender and recipients already see on the
 * file itself — no emails, user IDs or organization details.
 */
@Injectable()
export class VerifyService {
  constructor(private readonly prisma: PrismaService) {}

  async verifyHash(rawHash: string): Promise<VerifyResult> {
    const hash = String(rawHash ?? '')
      .trim()
      .toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) return { match: false };

    const request = await this.prisma.signingRequest.findFirst({
      where: { OR: [{ sealedPdfSha256: hash }, { evidenceSha256: hash }] },
      include: {
        document: { select: { title: true, checksumSha256: true } },
        signers: { select: { role: true } },
        events: {
          where: { sequence: { not: null } },
          orderBy: { sequence: 'asc' },
        },
      },
    });
    if (!request) return { match: false };

    const rows: AuditChainRow[] = request.events.map((event) => ({
      id: event.id,
      requestId: event.requestId,
      signerId: event.signerId,
      type: event.type,
      metadata: event.metadata ?? null,
      ipAddress: event.ipAddress ?? null,
      userAgent: event.userAgent ?? null,
      createdAt: event.createdAt.toISOString(),
      sequence: event.sequence as number,
      prevHash: event.prevHash ?? null,
      rowHash: event.rowHash ?? null,
    }));
    const chain = verifyEventChain(rows);

    return {
      match: true,
      fileKind: request.sealedPdfSha256 === hash ? 'signed-document' : 'certificate',
      requestId: request.id,
      title: request.title ?? request.document.title,
      status: request.status,
      completedAt: request.completedAt,
      documentSha256: request.document.checksumSha256,
      signerCount: request.signers.filter((signer) => signer.role !== 'CC').length,
      auditChain: {
        ok: chain.ok,
        chainedEvents: chain.chainedEvents,
        headHash: chain.ok ? chain.headHash : null,
      },
    };
  }
}

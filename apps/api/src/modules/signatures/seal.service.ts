import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from 'pdf-lib';
import { CertificateStatus, DocumentStatus, Prisma, SignerRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { MinioService } from '../../storage/minio.service';
import { decryptSecret, encryptSecret, sha256Hex } from '../../common/crypto';
import { auditFingerprint, buildAuditIntegrity, chainedEventRows } from './audit-chain';
import { createSelfSignedSealIdentity, saveSealedPdf, SealIdentity } from './pdf-seal';
import { requiredSignerChecks, satisfiedMethods } from './signer-verification';

/** Identifies the per-organization certificate Signara makes for sealing. */
export const SEAL_CERTIFICATE_SOURCE = 'document-seal';

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 54;
const CONTENT_BOTTOM = 72;

const INK = rgb(0.06, 0.09, 0.16);
const MUTED = rgb(0.42, 0.45, 0.5);
const RULE = rgb(0.82, 0.84, 0.88);
const SUCCESS = rgb(0.02, 0.47, 0.34);
const DANGER = rgb(0.72, 0.11, 0.11);

type FinalizePayload = Prisma.SigningRequestGetPayload<{
  include: {
    document: true;
    organization: { select: { name: true } };
    signers: {
      include: {
        signatures: true;
        check: {
          select: {
            accessCodeHash: true;
            requireEmailCode: true;
            verifiedAt: true;
            verifiedMethod: true;
          };
        };
      };
    };
    fields: true;
    events: true;
  };
}>;

export interface SealEvidence {
  organizationName: string;
  requestId: string;
  title: string;
  documentId: string;
  documentTitle: string;
  documentFileName: string;
  documentSha256: string | null;
  mode: string;
  status: string;
  createdAt: Date;
  completedAt: Date | null;
  finalizedAt: Date;
  audit: {
    ok: boolean;
    chainedEvents: number;
    legacyEvents: number;
    headHash: string | null;
    fingerprint: string;
  };
  signers: Array<{
    order: number;
    name: string | null;
    email: string;
    role: string;
    status: string;
    viewedAt: Date | null;
    signedAt: Date | null;
    authMethod: string | null;
    consentedAt: Date | null;
    consentVersion: string | null;
    requiredChecks: string[];
    satisfiedChecks: string[];
    verifiedAt: Date | null;
    fields: Array<{ label: string; value: string }>;
    signatures: Array<{
      type: string;
      signedAt: Date;
      ipAddress: string | null;
      signedHash: string | null;
      certificateSerial: string | null;
      drawn: boolean;
    }>;
  }>;
  events: Array<{
    sequence: number;
    type: string;
    at: Date;
    actor: string;
    ipAddress: string | null;
    metadata: string;
  }>;
}

export interface FinalizeResult {
  sealedPdfSha256: string | null;
  evidenceSha256: string;
  finalizedAt: Date;
}

function truncateText(value: string, maxLength: number): string {
  const characters = Array.from(value);
  return characters.length <= maxLength ? value : characters.slice(0, maxLength).join('');
}

/**
 * Makes a string safe for a PDF standard font (WinAnsi). Characters outside
 * Latin-1 become "?" rather than making `drawText` throw, and control
 * characters become spaces.
 */
function pdfText(value: unknown): string {
  const text = String(value ?? '');
  let out = '';
  for (const character of text.normalize('NFC')) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x0a || code === 0x0d || code === 0x09) out += ' ';
    else if (code >= 0x20 && code <= 0x7e) out += character;
    else if (code >= 0xa0 && code <= 0xff) out += character;
    else out += '?';
  }
  return out;
}

function formatDate(date: Date | null | undefined): string {
  if (!date) return '-';
  return `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

function formatValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.map((item) => formatValue(item)).join(', ');
  if (value && typeof value === 'object') return JSON.stringify(value);
  return String(value ?? '');
}

/** Draws the certificate pages onto a PDF with simple word wrapping. */
class CertificateWriter {
  private page!: PDFPage;
  private y = 0;

  constructor(
    private readonly document: PDFDocument,
    private readonly fonts: { regular: PDFFont; bold: PDFFont },
    private readonly footerLeft: string,
  ) {
    this.addPage();
  }

  addPage(): void {
    this.page = this.document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    this.y = PAGE_HEIGHT - MARGIN;
    this.page.drawText(pdfText(this.footerLeft), {
      x: MARGIN,
      y: 30,
      size: 7.5,
      font: this.fonts.regular,
      color: MUTED,
    });
  }

  finish(): void {
    const pages = this.document.getPages();
    pages.forEach((page, index) => {
      page.drawText(`Page ${index + 1} of ${pages.length}`, {
        x: PAGE_WIDTH - MARGIN - 60,
        y: 30,
        size: 7.5,
        font: this.fonts.regular,
        color: MUTED,
      });
    });
  }

  ensure(height: number): void {
    if (this.y - height < CONTENT_BOTTOM) this.addPage();
  }

  gap(height = 10): void {
    this.y -= height;
  }

  rule(color = RULE): void {
    this.ensure(12);
    this.page.drawLine({
      start: { x: MARGIN, y: this.y },
      end: { x: PAGE_WIDTH - MARGIN, y: this.y },
      thickness: 0.8,
      color,
    });
    this.y -= 10;
  }

  heading(text: string, size = 12): void {
    this.ensure(size + 14);
    this.y -= size + 4;
    this.page.drawText(pdfText(text), {
      x: MARGIN,
      y: this.y,
      size,
      font: this.fonts.bold,
      color: INK,
    });
    this.y -= 4;
  }

  paragraph(
    text: string,
    options: {
      size?: number;
      bold?: boolean;
      color?: ReturnType<typeof rgb>;
      indent?: number;
      after?: number;
      maxWidth?: number;
    } = {},
  ): void {
    const size = options.size ?? 9.5;
    const font = options.bold ? this.fonts.bold : this.fonts.regular;
    const indent = options.indent ?? 0;
    const maxWidth = options.maxWidth ?? PAGE_WIDTH - MARGIN * 2 - indent;
    const lineHeight = size * 1.35;
    const content = pdfText(text);
    const paragraphs = content.split(/\n/);

    for (const paragraph of paragraphs) {
      const words = paragraph.split(/\s+/).filter(Boolean);
      let line = '';
      const flush = () => {
        this.ensure(lineHeight);
        this.y -= lineHeight;
        this.page.drawText(line, {
          x: MARGIN + indent,
          y: this.y,
          size,
          font,
          color: options.color ?? INK,
        });
      };
      for (const word of words) {
        const candidate = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
          line = candidate;
          continue;
        }
        if (line) flush();
        line = '';
        let rest = word;
        while (font.widthOfTextAtSize(rest, size) > maxWidth) {
          let cut = rest.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut -= 1;
          line = rest.slice(0, cut);
          flush();
          rest = rest.slice(cut);
          line = '';
        }
        line = rest;
      }
      if (line) flush();
    }
    this.y -= options.after ?? 4;
  }

  keyValue(label: string, value: string, mono = false): void {
    this.ensure(15);
    this.y -= 13;
    this.page.drawText(pdfText(label), {
      x: MARGIN,
      y: this.y,
      size: 9,
      font: this.fonts.bold,
      color: MUTED,
    });
    this.paragraph(value, { size: mono ? 8 : 9.5, indent: 132, after: 0 });
  }
}

@Injectable()
export class DocumentSealService {
  private readonly logger = new Logger('DocumentSeal');

  constructor(
    private readonly prisma: PrismaService,
    private readonly minio: MinioService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Seals a completed request: a PAdES-sealed signed copy of the document (when
   * it is a PDF) and a sealed audit certificate. Stores both in object storage
   * and records their hashes on the request for the public verify page.
   */
  /** In-process guard so concurrent completions share one sealing run. */
  private readonly inFlight = new Map<string, Promise<FinalizeResult>>();

  async finalizeRequest(requestId: string): Promise<FinalizeResult> {
    const running = this.inFlight.get(requestId);
    if (running) return running;
    const work = this.finalizeRequestOnce(requestId);
    this.inFlight.set(requestId, work);
    try {
      return await work;
    } finally {
      if (this.inFlight.get(requestId) === work) this.inFlight.delete(requestId);
    }
  }

  private async finalizeRequestOnce(requestId: string): Promise<FinalizeResult> {
    const request = await this.prisma.signingRequest.findUnique({
      where: { id: requestId },
      include: {
        document: true,
        organization: { select: { name: true } },
        signers: {
          orderBy: { orderIndex: 'asc' },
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
        fields: true,
        events: true,
      },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    if (request.status !== DocumentStatus.COMPLETED) {
      throw new ConflictException('Only a completed request can be sealed');
    }

    const masterKey = this.config.get<string>('auth.cryptoMasterKey') ?? '';
    if (!masterKey) {
      throw new Error('CRYPTO_MASTER_KEY is not configured — cannot seal documents');
    }

    const finalizedAt = new Date();
    const identity = await this.ensureSealIdentity(
      request.organizationId,
      request.organization.name,
      masterKey,
    );
    const evidence = this.buildEvidence(request, finalizedAt);
    const timestampUrl = this.config.get<string>('seal.timestampUrl') || null;
    const webUrl = (
      this.config.get<string>('app.webUrl') ?? 'https://app.signara.innotel.us'
    ).replace(/\/$/, '');

    // Standalone audit certificate: the record anyone can keep beside the PDF.
    const certificateDoc = await PDFDocument.create();
    await this.writeCertificatePages(certificateDoc, evidence, {
      auditTrail: true,
      webUrl,
    });
    const certificateSealed = await saveSealedPdf(certificateDoc, identity, {
      name: request.organization.name,
      reason: 'Audit certificate issued by Signara',
      contactInfo: request.organization.name,
      location: 'Signara',
      signingTime: finalizedAt,
      timestampUrl,
    });
    const certificateBytes = Buffer.from(certificateSealed);
    const evidenceSha256 = sha256Hex(certificateBytes);
    const certificatePdfKey = `${request.organizationId}/signed/${request.id}/certificate.pdf`;
    await this.minio.put(certificatePdfKey, certificateBytes, 'application/pdf', evidenceSha256);

    // Sealed copy of the signed document, when the source is a PDF.
    let sealedPdfKey: string | null = null;
    let sealedPdfSha256: string | null = null;
    let sealedPdfSizeBytes: bigint | null = null;
    if (this.looksLikePdf(request.document)) {
      try {
        const source = await this.minio.getBuffer(request.document.fileKey);
        const signedDoc = await PDFDocument.load(source, { updateMetadata: false });
        await this.writeCertificatePages(signedDoc, evidence, {
          auditTrail: false,
          webUrl,
        });
        const signedSealed = await saveSealedPdf(signedDoc, identity, {
          name: request.organization.name,
          reason: 'Signed document sealed by Signara',
          contactInfo: request.organization.name,
          location: 'Signara',
          signingTime: finalizedAt,
          timestampUrl,
        });
        const signedBytes = Buffer.from(signedSealed);
        sealedPdfSha256 = sha256Hex(signedBytes);
        sealedPdfSizeBytes = BigInt(signedBytes.length);
        sealedPdfKey = `${request.organizationId}/signed/${request.id}/signed.pdf`;
        await this.minio.put(sealedPdfKey, signedBytes, 'application/pdf', sealedPdfSha256);
      } catch (error) {
        // The certificate is still produced; a source that pdf-lib cannot read
        // leaves the request without a sealed document rather than failing the
        // whole finalization.
        this.logger.warn(
          `could not seal the document for request ${requestId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        sealedPdfKey = null;
        sealedPdfSha256 = null;
        sealedPdfSizeBytes = null;
      }
    }

    await this.prisma.signingRequest.update({
      where: { id: requestId },
      data: {
        sealedPdfKey,
        sealedPdfSha256,
        sealedPdfSizeBytes,
        certificatePdfKey,
        evidenceSha256,
        finalizedAt,
        // Anchor the chain the first time it verifies, so later edits or
        // removed tail events cannot pass as intact. A re-seal after tampering
        // keeps the original anchor on purpose.
        ...(request.auditHeadHash === null && evidence.audit.ok && evidence.audit.headHash !== null
          ? {
              auditHeadHash: evidence.audit.headHash,
              auditFingerprint: evidence.audit.fingerprint,
              auditEventCount: evidence.audit.chainedEvents,
            }
          : {}),
      },
    });

    this.logger.log(
      `sealed request ${requestId} (signed=${sealedPdfSha256 ? 'yes' : 'no'}, certificate=${evidenceSha256.slice(0, 12)})`,
    );

    return { sealedPdfSha256, evidenceSha256, finalizedAt };
  }

  private looksLikePdf(document: {
    contentType: string | null;
    fileName: string;
    fileKey: string;
  }): boolean {
    return (
      document.contentType === 'application/pdf' ||
      document.fileName.toLowerCase().endsWith('.pdf') ||
      document.fileKey.toLowerCase().endsWith('.pdf')
    );
  }

  /**
   * The organization's seal identity: a self-signed certificate and its
   * encrypted private key stored in SigningCertificate. Reused while it is
   * active, unexpired and the key decrypts; otherwise a new one is made.
   */
  private async ensureSealIdentity(
    organizationId: string,
    organizationName: string,
    masterKey: string,
  ): Promise<SealIdentity> {
    const findExisting = () =>
      this.prisma.signingCertificate.findFirst({
        where: {
          organizationId,
          sourceRef: SEAL_CERTIFICATE_SOURCE,
          status: CertificateStatus.ACTIVE,
        },
        orderBy: { createdAt: 'desc' },
      });
    const fromRow = (row: {
      certificatePem: string;
      chainPem: string | null;
      privateKeyEnc: string | null;
      notAfter: Date;
    }): SealIdentity | null => {
      if (!row.privateKeyEnc || row.notAfter.getTime() <= Date.now()) return null;
      try {
        return {
          certificateChainPem: [row.certificatePem],
          privateKeyPem: decryptSecret(row.privateKeyEnc, masterKey),
        };
      } catch {
        return null;
      }
    };

    const existing = await findExisting();
    if (existing) {
      const identity = fromRow(existing);
      if (identity) return identity;
    }

    // Two completions at once must not mint two seal identities; serialize on
    // the organization for the length of the transaction.
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`seal:${organizationId}`}))`;
      const again = await tx.signingCertificate.findFirst({
        where: {
          organizationId,
          sourceRef: SEAL_CERTIFICATE_SOURCE,
          status: CertificateStatus.ACTIVE,
        },
        orderBy: { createdAt: 'desc' },
      });
      if (again) {
        const identity = fromRow(again);
        if (identity) return identity;
      }

      const { privateKey, publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const commonName = truncateText(organizationName.trim() || 'Signara', 64);
      const generated = createSelfSignedSealIdentity({
        commonName,
        organization: organizationName,
        privateKeyPem: privateKey,
        publicKeyPem: publicKey,
      });
      const parsed = new X509Certificate(generated.certificatePem);
      await tx.signingCertificate.create({
        data: {
          organizationId,
          provider: 'INTERNAL_PKI',
          status: CertificateStatus.ACTIVE,
          commonName,
          email: null,
          serialNumber: parsed.serialNumber,
          subjectDN: parsed.subject,
          issuerDN: parsed.issuer,
          notBefore: new Date(parsed.validFrom),
          notAfter: new Date(parsed.validTo),
          certificatePem: generated.certificatePem,
          chainPem: null,
          privateKeyEnc: encryptSecret(privateKey, masterKey),
          keyAlgorithm: 'RSA',
          validationLevel: 'SES',
          sourceRef: SEAL_CERTIFICATE_SOURCE,
          metadata: { purpose: SEAL_CERTIFICATE_SOURCE },
        },
      });
      return {
        certificateChainPem: [generated.certificatePem],
        privateKeyPem: privateKey,
      };
    });
  }

  /** Collects the facts both artifacts print, with the chain checked now. */
  private buildEvidence(request: FinalizePayload, finalizedAt: Date): SealEvidence {
    const rows = chainedEventRows(request.events);
    const anchor = {
      headHash: request.auditHeadHash ?? null,
      fingerprint: request.auditFingerprint ?? null,
      chainedEvents: request.auditEventCount ?? null,
    };
    const integrity = buildAuditIntegrity(request.events, anchor);
    const fingerprint = integrity.ok
      ? integrity.fingerprint
      : auditFingerprint(rows.map(({ prevHash: _prev, rowHash: _row, ...fields }) => fields));
    const signerLabels = new Map(
      request.signers.map((signer) => [signer.id, signer.name ?? signer.email]),
    );

    return {
      organizationName: request.organization.name,
      requestId: request.id,
      title: request.title ?? request.document.title,
      documentId: request.document.id,
      documentTitle: request.document.title,
      documentFileName: request.document.fileName,
      documentSha256: request.document.checksumSha256,
      mode: request.mode,
      status: request.status,
      createdAt: request.createdAt,
      completedAt: request.completedAt,
      finalizedAt,
      audit: {
        chainedEvents: integrity.chainedEvents,
        headHash: integrity.ok ? integrity.headHash : null,
        legacyEvents: integrity.legacyEvents,
        ok: integrity.ok,
        fingerprint,
      },
      signers: request.signers.map((signer) => ({
        order: signer.orderIndex + 1,
        name: signer.name,
        email: signer.email,
        role: signer.role,
        status: signer.status,
        viewedAt: signer.viewedAt,
        signedAt: signer.signedAt,
        authMethod: signer.authMethod,
        consentedAt: signer.consentedAt,
        consentVersion: signer.consentVersion,
        requiredChecks: requiredSignerChecks(
          signer.check
            ? {
                accessCodeHash: signer.check.accessCodeHash,
                requireEmailCode: signer.check.requireEmailCode,
              }
            : null,
        ),
        satisfiedChecks: satisfiedMethods(signer.check?.verifiedMethod),
        verifiedAt: signer.check?.verifiedAt ?? null,
        fields: request.fields
          .filter((field) => field.signerId === signer.id && field.value !== null)
          .map((field) => ({
            label: field.name ?? field.key ?? field.type,
            value: formatValue(field.value),
          })),
        signatures: signer.signatures.map((signature) => ({
          type: signature.type,
          signedAt: signature.signedAt,
          ipAddress: signature.ipAddress,
          signedHash: signature.signedHash,
          certificateSerial: signature.certificateSerial,
          drawn: Boolean(signature.imageKey),
        })),
      })),
      events: rows.map((row) => ({
        sequence: row.sequence,
        type: row.type,
        at: new Date(row.createdAt),
        actor:
          (row.signerId && signerLabels.get(row.signerId)) ||
          (typeof (row.metadata as { by?: unknown } | null)?.by === 'string'
            ? String((row.metadata as { by: string }).by)
            : 'system'),
        ipAddress: row.ipAddress,
        metadata: row.metadata ? JSON.stringify(row.metadata) : '',
      })),
    };
  }

  private async writeCertificatePages(
    document: PDFDocument,
    evidence: SealEvidence,
    options: { auditTrail: boolean; webUrl: string },
  ): Promise<void> {
    const regular = await document.embedFont(StandardFonts.Helvetica);
    const bold = await document.embedFont(StandardFonts.HelveticaBold);
    const writer = new CertificateWriter(
      document,
      { regular, bold },
      `${evidence.organizationName} - Issued by Signara - Verify a copy at ${options.webUrl}/verify`,
    );
    const page = document.getPages()[document.getPageCount() - 1];
    // Title banner on the first certificate page.
    page.drawRectangle({
      x: 0,
      y: PAGE_HEIGHT - 96,
      width: PAGE_WIDTH,
      height: 96,
      color: INK,
    });
    page.drawText('Certificate of Completion', {
      x: MARGIN,
      y: PAGE_HEIGHT - 56,
      size: 20,
      font: bold,
      color: rgb(1, 1, 1),
    });
    page.drawText(pdfText(evidence.organizationName), {
      x: MARGIN,
      y: PAGE_HEIGHT - 76,
      size: 10,
      font: regular,
      color: rgb(0.78, 0.82, 0.9),
    });
    // The writer starts at the top margin; clear the banner before continuing.
    writer.gap(46);

    writer.paragraph(evidence.title, { size: 15, bold: true, after: 2 });
    writer.paragraph(
      `Request ${evidence.requestId} - ${evidence.mode.toLowerCase()} signing - ${evidence.status.toLowerCase()}`,
      { size: 9, color: MUTED, after: 8 },
    );
    writer.rule();

    writer.heading('Summary', 11);
    writer.keyValue('Document', evidence.documentTitle);
    writer.keyValue('Document ID', evidence.documentId);
    writer.keyValue('Document SHA-256', evidence.documentSha256 ?? 'not recorded', true);
    writer.keyValue('Created', formatDate(evidence.createdAt));
    writer.keyValue('Completed', formatDate(evidence.completedAt));
    writer.keyValue(
      'Signers',
      String(evidence.signers.filter((s) => s.role !== SignerRole.CC).length),
    );
    writer.keyValue(
      'Audit trail',
      evidence.audit.ok
        ? `Intact - ${evidence.audit.chainedEvents} chained event(s)${
            evidence.audit.legacyEvents
              ? `, ${evidence.audit.legacyEvents} event(s) from before the chain`
              : ''
          }`
        : 'BROKEN - the audit chain did not verify',
      false,
    );
    writer.gap(4);
    writer.paragraph(`Audit fingerprint: ${evidence.audit.fingerprint}`, {
      size: 8,
      color: MUTED,
      after: 8,
    });
    writer.rule();

    writer.heading('Signers', 11);
    if (evidence.signers.length === 0) {
      writer.paragraph('No signers are recorded on this request.', { color: MUTED });
    }
    for (const signer of evidence.signers) {
      writer.ensure(80);
      writer.paragraph(
        `${signer.order}. ${signer.name ?? signer.email}${signer.name ? ` <${signer.email}>` : ''}`,
        { size: 10.5, bold: true, after: 1 },
      );
      writer.paragraph(`${signer.role.toLowerCase()} - ${signer.status.toLowerCase()}`, {
        size: 8.5,
        color: MUTED,
        after: 3,
      });
      writer.keyValue('Viewed', formatDate(signer.viewedAt));
      writer.keyValue('Signed', formatDate(signer.signedAt));
      writer.keyValue('Authentication', signer.authMethod ?? 'email link');
      writer.keyValue(
        'Identity check',
        signer.requiredChecks.length === 0
          ? 'None required'
          : `${signer.requiredChecks
              .map((check) =>
                signer.satisfiedChecks.includes(check)
                  ? `${check} (passed)`
                  : `${check} (not verified)`,
              )
              .join(', ')}${signer.verifiedAt ? ` ${formatDate(signer.verifiedAt)}` : ''}`,
      );
      writer.keyValue(
        'Consent',
        signer.consentedAt
          ? `Agreed to electronic records ${formatDate(signer.consentedAt)}${
              signer.consentVersion ? ` (${signer.consentVersion})` : ''
            }`
          : 'Not recorded',
      );
      for (const signature of signer.signatures) {
        writer.keyValue(
          'Signature',
          `${signature.type.toLowerCase()}${signature.drawn ? ' (drawn)' : ''} - ${formatDate(
            signature.signedAt,
          )}${signature.ipAddress ? ` - IP ${signature.ipAddress}` : ''}`,
        );
        if (signature.signedHash) {
          writer.keyValue('Signed hash', signature.signedHash, true);
        }
        if (signature.certificateSerial) {
          writer.keyValue('Certificate', signature.certificateSerial, true);
        }
      }
      if (signer.fields.length > 0) {
        writer.paragraph('Fields completed:', { size: 9, bold: true, after: 1 });
        for (const field of signer.fields) {
          writer.paragraph(`${field.label}: ${field.value}`, {
            size: 9,
            indent: 12,
            after: 0,
          });
        }
      }
      writer.gap(10);
    }

    if (options.auditTrail) {
      writer.addPage();
      writer.heading('Audit trail', 13);
      writer.paragraph(
        evidence.audit.ok
          ? `The chain verified: ${evidence.audit.chainedEvents} event(s) in sequence, head ${evidence.audit.headHash ?? '-'}.`
          : 'WARNING: the audit chain did not verify. The record may have been changed.',
        { size: 9.5, color: evidence.audit.ok ? SUCCESS : DANGER, after: 8 },
      );
      writer.paragraph(`Audit fingerprint: ${evidence.audit.fingerprint}`, {
        size: 8,
        color: MUTED,
        after: 8,
      });
      writer.rule();
      for (const event of evidence.events) {
        writer.ensure(40);
        writer.paragraph(
          `#${event.sequence}  ${formatDate(event.at)}  ${event.type}  ${event.actor}${
            event.ipAddress ? `  IP ${event.ipAddress}` : ''
          }`,
          { size: 9, bold: true, after: 0 },
        );
        if (event.metadata && event.metadata !== '{}') {
          writer.paragraph(event.metadata, {
            size: 7.5,
            color: MUTED,
            indent: 10,
            after: 3,
          });
        }
      }
      if (evidence.events.length === 0) {
        writer.paragraph('No chained events were recorded.', { color: MUTED });
      }
    }

    writer.finish();
  }
}

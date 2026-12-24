/**
 * Client-side API shapes. These mirror the NestJS DTOs / Prisma returns for
 * the screens the web app renders. Keep in sync with apps/api.
 */

export type DocumentStatus =
  | 'DRAFT'
  | 'AWAITING_SIGNATURE'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'VOIDED'
  | 'CANCELLED' // us-english-ignore: wire status value
  | 'EXPIRED';

export interface DocumentVersion {
  id: string;
  version: number;
  fileKey: string;
  sizeBytes: string; // BigInt serializes as string
  checksumSha256: string;
  changeNote: string | null;
  createdAt: string;
  createdById: string | null;
}

export interface SigningRequestLite {
  id: string;
  status: DocumentStatus;
  mode: 'SEQUENTIAL' | 'PARALLEL';
  title: string | null;
  createdAt: string;
}

export interface DocumentDetail {
  id: string;
  title: string;
  description: string | null;
  fileName: string;
  fileKey: string;
  contentType: string | null;
  sizeBytes: string;
  checksumSha256: string;
  status: DocumentStatus;
  tags: string[];
  version: number;
  updatedAt: string;
  createdAt: string;
  /** The template whose placed fields this document carries, if any. */
  templateId: string | null;
  versions: DocumentVersion[];
  signingRequests: SigningRequestLite[];
}

export type FieldType =
  | 'SIGNATURE'
  | 'INITIAL'
  | 'DATE'
  | 'TEXT'
  | 'CHECKBOX'
  | 'DROPDOWN'
  | 'ATTACHMENT'
  | 'NAME'
  | 'EMAIL'
  | 'COMPANY'
  | 'JOB_TITLE'
  | 'PHONE'
  | 'ADDRESS'
  | 'CUSTOM';

export interface TemplateField {
  id?: string;
  type: FieldType;
  name: string | null;
  key: string | null;
  isRequired: boolean;
  pageNumber: number;
  /** Which signer fills this field, by order index (0 = first signer). */
  assigneeOrder: number;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  options?: unknown;
}

/**
 * A placed field on a live signing request, as the signer filling it sees it.
 * Copied from the template at send time, so it is what the signer was actually
 * asked, not what the template says today.
 */
export interface RequestField {
  id: string;
  type: FieldType;
  name: string | null;
  key: string | null;
  isRequired: boolean;
  pageNumber: number;
  x: number | null;
  y: number | null;
  width: number | null;
  height: number | null;
  options?: unknown;
  value?: unknown;
  filledAt?: string | null;
}

export interface TemplateDetail {
  id: string;
  name: string;
  description: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  variables: Record<string, string> | null;
  updatedAt: string;
  fields: TemplateField[];
}

export type SignerRole = 'SIGNER' | 'APPROVER' | 'CC';

export interface SignerDraft {
  email: string;
  name?: string;
  role: SignerRole;
  orderIndex: number;
  /** Email a one-time code when the signer opens the link. */
  requireEmailCode?: boolean;
  /** A code the sender hands the signer another way. */
  accessCode?: string;
}

export type SignerCheckMethod = 'access_code' | 'email_code';

/** What the sender sees about a signer's identity checks (never the hashes). */
export interface SignerVerification {
  accessCodeRequired: boolean;
  emailCodeRequired: boolean;
  verifiedAt: string | null;
  verifiedMethod: string | null;
}

export interface RequestSigner {
  id: string;
  email: string;
  name: string | null;
  role: SignerRole;
  status: string;
  orderIndex: number;
  viewedAt?: string | null;
  signedAt?: string | null;
  consentedAt?: string | null;
  consentVersion?: string | null;
  verification?: SignerVerification;
}

/** Tamper-evidence result over a request's hash-chained audit events. */
export interface AuditIntegrity {
  algorithm: string;
  ok: boolean;
  chainedEvents: number;
  legacyEvents: number;
  headHash?: string | null;
  fingerprint?: string;
  brokenAtSequence?: number;
  /** `broken_link`: an event fails its hash or order. `anchor_mismatch`: the
   *  chain no longer matches the head/fingerprint sealed earlier. */
  reason?: 'broken_link' | 'anchor_mismatch';
  /** Whether the chain was checked against the anchor stored at sealing. */
  anchorChecked?: boolean;
}

/** A signing request as the sender's detail view reads it. */
export interface RequestDetail {
  id: string;
  status: DocumentStatus;
  mode: 'SEQUENTIAL' | 'PARALLEL';
  title: string | null;
  message: string | null;
  deadline: string | null;
  createdAt: string;
  completedAt: string | null;
  finalizedAt?: string | null;
  documentId: string;
  sealedPdfSha256?: string | null;
  evidenceSha256?: string | null;
  document: { id: string; title: string; fileName: string };
  signers: RequestSigner[];
  events: Array<{ id: string; type: string; createdAt: string; signerId?: string | null }>;
  auditIntegrity: AuditIntegrity;
}

/** Public hash lookup result from POST /api/v1/verify. */
export type VerifyResult =
  | { match: false }
  | {
      match: true;
      fileKind: 'signed-document' | 'certificate';
      requestId: string;
      title: string;
      status: string;
      completedAt: string | null;
      documentSha256: string | null;
      signerCount: number;
      auditChain: { ok: boolean; chainedEvents: number; headHash: string | null };
    };

export interface CreatedSigningRequest {
  id: string;
  status: DocumentStatus;
  mode: 'SEQUENTIAL' | 'PARALLEL';
  title: string | null;
  message: string | null;
  deadline: string | null;
  document: { id: string; title: string; fileName: string };
  signers: Array<{
    id: string;
    email: string;
    name: string | null;
    role: SignerRole;
    status: string;
    orderIndex: number;
  }>;
}

-- Evidence chain, sealed signed copies and signer identity checks.
--
-- Capabilities adapted from SignuDoc (MIT) into Signara's own model:
--
-- 1. Signature events form a per-request hash chain. Each chained row stores
--    its sequence, the hash of the row before it and a SHA-256 over its own
--    fields, so a changed, removed or reordered row breaks verification from
--    that point on. Rows written before this migration keep a NULL sequence
--    and are left out of the chain rather than rewritten.
ALTER TYPE "SignatureEventType" ADD VALUE 'VERIFIED';
ALTER TYPE "SignatureEventType" ADD VALUE 'SIGNER_CORRECTED';

ALTER TABLE "SignatureEvent" ADD COLUMN "sequence" INTEGER;
ALTER TABLE "SignatureEvent" ADD COLUMN "prevHash" TEXT;
ALTER TABLE "SignatureEvent" ADD COLUMN "rowHash" TEXT;

CREATE UNIQUE INDEX "SignatureEvent_requestId_sequence_key" ON "SignatureEvent"("requestId", "sequence");

-- 2. Sealed artifacts produced when a request completes: a PAdES-sealed copy
--    of the signed PDF and a sealed audit certificate. The two hashes are the
--    public lookup keys for /verify, so each is indexed on its own.
ALTER TABLE "SigningRequest" ADD COLUMN "sealedPdfKey" TEXT;
ALTER TABLE "SigningRequest" ADD COLUMN "sealedPdfSha256" TEXT;
ALTER TABLE "SigningRequest" ADD COLUMN "sealedPdfSizeBytes" BIGINT;
ALTER TABLE "SigningRequest" ADD COLUMN "certificatePdfKey" TEXT;
ALTER TABLE "SigningRequest" ADD COLUMN "evidenceSha256" TEXT;
ALTER TABLE "SigningRequest" ADD COLUMN "finalizedAt" TIMESTAMP(3);

-- Chain anchor recorded at first finalization, so a chain truncated or
-- rewritten after sealing no longer verifies as intact.
ALTER TABLE "SigningRequest" ADD COLUMN "auditHeadHash" TEXT;
ALTER TABLE "SigningRequest" ADD COLUMN "auditFingerprint" TEXT;
ALTER TABLE "SigningRequest" ADD COLUMN "auditEventCount" INTEGER;

CREATE INDEX "SigningRequest_sealedPdfSha256_idx" ON "SigningRequest"("sealedPdfSha256");
CREATE INDEX "SigningRequest_evidenceSha256_idx" ON "SigningRequest"("evidenceSha256");

-- 3. Consent to electronic records, captured when the signer signs.
ALTER TABLE "Signer" ADD COLUMN "consentedAt" TIMESTAMP(3);
ALTER TABLE "Signer" ADD COLUMN "consentVersion" TEXT;

-- 4. Identity checks a sender can ask of one signer: an access code they hand
--    over another way, or a one-time code emailed when the signer opens the
--    link. Kept in its own table so no signer list or include leaks the hashes.
CREATE TABLE "SignerCheck" (
    "signerId" TEXT NOT NULL,
    "accessCodeHash" TEXT,
    "accessCodeAttempts" INTEGER NOT NULL DEFAULT 0,
    "accessCodeLockedUntil" TIMESTAMP(3),
    "requireEmailCode" BOOLEAN NOT NULL DEFAULT false,
    "emailCodeHash" TEXT,
    "emailCodeExpiresAt" TIMESTAMP(3),
    "emailCodeAttempts" INTEGER NOT NULL DEFAULT 0,
    "emailCodeSentAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "verifiedMethod" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SignerCheck_pkey" PRIMARY KEY ("signerId")
);

ALTER TABLE "SignerCheck" ADD CONSTRAINT "SignerCheck_signerId_fkey"
    FOREIGN KEY ("signerId") REFERENCES "Signer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

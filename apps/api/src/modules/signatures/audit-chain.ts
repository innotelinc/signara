import { createHash } from 'node:crypto';

/**
 * Tamper-evident audit chain for signing events, adapted from SignuDoc's
 * per-envelope audit chain (MIT License, Copyright (c) 2026 Nyllon Software).
 *
 * Every chained row stores the hash of the row before it and a SHA-256 over its
 * own fields. Changing, removing or reordering a row breaks the chain from that
 * point on, which `verifyEventChain` reports. Rows written before the chain
 * existed have no sequence and are left out of it rather than rewritten.
 */

/** The fields of a signing event that the chain commits to. */
export interface ChainedEventFields {
  id: string;
  requestId: string;
  signerId: string | null;
  type: string;
  metadata: unknown;
  ipAddress: string | null;
  userAgent: string | null;
  /** ISO-8601 timestamp; stored as a Date, hashed in a lossless form. */
  createdAt: string;
  sequence: number;
}

export interface AuditChainRow extends ChainedEventFields {
  prevHash: string | null;
  rowHash: string | null;
}

export type AuditChainCheck =
  | { ok: true; chainedEvents: number; headHash: string | null }
  | { ok: false; chainedEvents: number; brokenAtSequence: number };

/**
 * JSON with object keys in sorted order and undefined members left out, so a
 * value hashes the same before it is stored and after Postgres hands it back
 * from a jsonb column (which keeps neither key order nor undefined).
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;

    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }

  return JSON.stringify(value ?? null);
}

/**
 * Normalizes metadata to what a JSON column will return: undefined members
 * dropped and Dates turned into strings. Hashing the stored form keeps the
 * value computed at write time equal to the one recomputed at verify time.
 */
export function normalizeMetadataForChain(metadata: unknown): unknown {
  if (metadata === undefined || metadata === null) return null;
  return JSON.parse(JSON.stringify(metadata)) as unknown;
}

/** The hash of one chained row, given the hash of the row before it. */
export function computeEventRowHash(
  previousHash: string | null,
  fields: ChainedEventFields,
): string {
  return createHash('sha256')
    .update(previousHash ?? '')
    .update('\n')
    .update(canonicalJson(fields))
    .digest('hex');
}

/**
 * Recomputes a request's chain and reports the first row that disagrees.
 * Rows are expected in sequence order; unchained rows (sequence null) are not
 * part of the chain and must not be passed here.
 */
export function verifyEventChain(rows: AuditChainRow[]): AuditChainCheck {
  let previousHash: string | null = null;
  let expectedSequence = 1;

  for (const row of rows) {
    const { prevHash, rowHash, ...fields } = row;

    if (
      row.sequence !== expectedSequence ||
      prevHash !== previousHash ||
      rowHash !== computeEventRowHash(previousHash, fields)
    ) {
      return {
        brokenAtSequence: expectedSequence,
        chainedEvents: rows.length,
        ok: false,
      };
    }

    previousHash = rowHash;
    expectedSequence += 1;
  }

  return { chainedEvents: rows.length, headHash: previousHash, ok: true };
}

/**
 * A SHA-256 over every chained event in the request, in chain order. Printed
 * on the signed copy and the audit certificate so the record held in the
 * database can later be shown to be the one the certificate was made from.
 */
export function auditFingerprint(rows: ChainedEventFields[]): string {
  return createHash('sha256').update(canonicalJson(rows)).digest('hex');
}

/** A SignatureEvent row as Prisma returns it, including unchained legacy rows. */
export interface EvidenceEventRow {
  id: string;
  requestId: string;
  signerId: string | null;
  type: string;
  metadata: unknown;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: Date;
  sequence: number | null;
  prevHash: string | null;
  rowHash: string | null;
}

/** Anchor stored on the request the first time it was sealed. */
export interface ChainAnchor {
  headHash: string | null;
  fingerprint: string | null;
  chainedEvents: number | null;
}

export type AuditIntegrity =
  | {
      algorithm: 'SHA-256';
      ok: true;
      chainedEvents: number;
      legacyEvents: number;
      headHash: string | null;
      fingerprint: string;
      /** Whether a sealed anchor existed and matched the recomputed chain. */
      anchorChecked: boolean;
    }
  | {
      algorithm: 'SHA-256';
      ok: false;
      chainedEvents: number;
      legacyEvents: number;
      /** `broken_link`: a row fails its hash or order. `anchor_mismatch`: the
       *  remaining chain no longer matches the head/fingerprint sealed earlier. */
      reason: 'broken_link' | 'anchor_mismatch';
      brokenAtSequence?: number;
    };

/** The chained rows in sequence order; unchained legacy rows are left out. */
export function chainedEventRows(events: EvidenceEventRow[]): AuditChainRow[] {
  return events
    .filter((event) => event.sequence !== null && event.rowHash !== null)
    .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
    .map((event) => ({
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
      rowHash: event.rowHash,
    }));
}

/**
 * Recomputes a request's chain and, when the request was already sealed, checks
 * it against the anchor recorded then. Without the anchor check, deleting the
 * tail events (or clearing their sequence) would still verify as intact.
 */
export function buildAuditIntegrity(
  events: EvidenceEventRow[],
  anchor?: ChainAnchor | null,
): AuditIntegrity {
  const rows = chainedEventRows(events);
  const legacyEvents = events.length - rows.length;
  const chain = verifyEventChain(rows);
  if (!chain.ok) {
    return {
      algorithm: 'SHA-256',
      ok: false,
      reason: 'broken_link',
      chainedEvents: chain.chainedEvents,
      legacyEvents,
      brokenAtSequence: chain.brokenAtSequence,
    };
  }

  const fingerprint = auditFingerprint(
    rows.map(({ prevHash: _prev, rowHash: _row, ...fields }) => fields),
  );
  const anchorChecked = Boolean(anchor && anchor.headHash !== null && anchor.fingerprint !== null);
  if (
    anchorChecked &&
    anchor &&
    (anchor.headHash !== chain.headHash ||
      anchor.fingerprint !== fingerprint ||
      (anchor.chainedEvents !== null && anchor.chainedEvents !== chain.chainedEvents))
  ) {
    return {
      algorithm: 'SHA-256',
      ok: false,
      reason: 'anchor_mismatch',
      chainedEvents: chain.chainedEvents,
      legacyEvents,
    };
  }

  return {
    algorithm: 'SHA-256',
    ok: true,
    chainedEvents: chain.chainedEvents,
    legacyEvents,
    headHash: chain.headHash,
    fingerprint,
    anchorChecked,
  };
}

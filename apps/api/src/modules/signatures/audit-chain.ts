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

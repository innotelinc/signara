import {
  AuditChainRow,
  auditFingerprint,
  buildAuditIntegrity,
  canonicalJson,
  computeEventRowHash,
  EvidenceEventRow,
  normalizeMetadataForChain,
  verifyEventChain,
} from './audit-chain';

const baseFields = {
  id: 'ev-1',
  requestId: 'req-1',
  signerId: 's-1',
  type: 'SIGNED',
  metadata: { b: 2, a: 1, nested: { z: true, y: null } },
  ipAddress: '203.0.113.5',
  userAgent: 'browser',
  createdAt: '2026-12-24T10:00:00.000Z',
  sequence: 1,
};

function makeChain(count: number): AuditChainRow[] {
  const rows: AuditChainRow[] = [];
  let previous: string | null = null;
  for (let index = 1; index <= count; index += 1) {
    const fields = {
      ...baseFields,
      id: `ev-${index}`,
      sequence: index,
      metadata: { event: index },
    };
    const rowHash = computeEventRowHash(previous, fields);
    rows.push({ ...fields, prevHash: previous, rowHash });
    previous = rowHash;
  }
  return rows;
}

describe('signing audit chain', () => {
  it('hashes JSON the same whatever the key order, as jsonb returns it', () => {
    expect(canonicalJson({ b: 2, a: { y: 1, x: 2 }, skip: undefined })).toBe(
      '{"a":{"x":2,"y":1},"b":2}',
    );
    expect(canonicalJson([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]');
    expect(canonicalJson(null)).toBe('null');
  });

  it('normalizes metadata to the stored JSON form before hashing', () => {
    expect(normalizeMetadataForChain({ a: 1, b: undefined })).toEqual({ a: 1 });
    expect(normalizeMetadataForChain(undefined)).toBeNull();
  });

  it('produces a stable row hash for the same fields', () => {
    const first = computeEventRowHash(null, baseFields);
    const second = computeEventRowHash(null, {
      ...baseFields,
      metadata: { nested: { y: null, z: true }, a: 1, b: 2 },
    });
    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(computeEventRowHash('previous', baseFields)).not.toBe(first);
  });

  it('verifies an intact chain and reports its head', () => {
    const rows = makeChain(3);
    expect(verifyEventChain(rows)).toEqual({
      ok: true,
      chainedEvents: 3,
      headHash: rows[2].rowHash,
    });
  });

  it('reports the first row when metadata was edited', () => {
    const rows = makeChain(3);
    rows[1] = { ...rows[1], metadata: { event: 999 } };
    expect(verifyEventChain(rows)).toEqual({
      ok: false,
      chainedEvents: 3,
      brokenAtSequence: 2,
    });
  });

  it('detects a deleted row as a sequence gap, and a reorder as a broken link', () => {
    const deleted = makeChain(3).filter((row) => row.sequence !== 2);
    expect(verifyEventChain(deleted)).toEqual({
      ok: false,
      chainedEvents: 2,
      brokenAtSequence: 2,
    });

    const reordered = makeChain(3);
    expect(verifyEventChain([reordered[1], reordered[0], reordered[2]]).ok).toBe(false);
  });

  it('anchors the chain at sealing and flags truncation or a rewritten tail', () => {
    const eventRows = (count: number): EvidenceEventRow[] =>
      makeChain(count).map((row) => ({
        id: row.id,
        requestId: row.requestId,
        signerId: row.signerId,
        type: row.type,
        metadata: row.metadata,
        ipAddress: row.ipAddress,
        userAgent: row.userAgent,
        createdAt: new Date(row.createdAt),
        sequence: row.sequence,
        prevHash: row.prevHash,
        rowHash: row.rowHash,
      }));
    const rows = eventRows(3);
    const first = buildAuditIntegrity(rows);
    if (!first.ok) throw new Error('expected an intact chain');
    expect(first).toMatchObject({ ok: true, anchorChecked: false, chainedEvents: 3 });

    const anchor = {
      headHash: first.headHash,
      fingerprint: first.fingerprint,
      chainedEvents: 3,
    };
    expect(buildAuditIntegrity(rows, anchor)).toMatchObject({
      ok: true,
      anchorChecked: true,
      chainedEvents: 3,
    });

    // Removing the newest event leaves a valid prefix chain that must still fail.
    expect(buildAuditIntegrity(rows.slice(0, 2), anchor)).toMatchObject({
      ok: false,
      reason: 'anchor_mismatch',
      chainedEvents: 2,
    });

    // Clearing the sequence on the tail hides it as a legacy row; same verdict.
    const legacyTail = rows.map((row, index) =>
      index === 2 ? { ...row, sequence: null, prevHash: null, rowHash: null } : row,
    );
    expect(buildAuditIntegrity(legacyTail, anchor)).toMatchObject({
      ok: false,
      reason: 'anchor_mismatch',
      chainedEvents: 2,
      legacyEvents: 1,
    });

    const tampered = rows.map((row, index) =>
      index === 1 ? { ...row, metadata: { event: 999 } } : row,
    );
    expect(buildAuditIntegrity(tampered, anchor)).toMatchObject({
      ok: false,
      reason: 'broken_link',
      brokenAtSequence: 2,
    });
  });

  it('fingerprints the same events identically across key orders', () => {
    const rows = makeChain(2);
    const fields = rows.map(({ prevHash: _prev, rowHash: _row, ...rest }) => rest);
    expect(auditFingerprint(fields)).toBe(auditFingerprint([...fields].reverse().reverse()));
    expect(auditFingerprint(fields)).toMatch(/^[a-f0-9]{64}$/);
  });
});

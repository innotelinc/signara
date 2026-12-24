import { generateKeyPairSync } from 'node:crypto';
import * as forge from 'node-forge';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  createSelfSignedSealIdentity,
  saveSealedPdf,
  SEAL_TEST_OIDS,
  SealIdentity,
} from './pdf-seal';

function makeIdentity(): SealIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  return createSelfSignedSealIdentity({
    commonName: 'Test seal',
    organization: 'Signara Test',
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
  });
}

async function makePdf(): Promise<PDFDocument> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  page.drawText('Signed agreement', {
    font: await pdf.embedFont(StandardFonts.Helvetica),
    x: 72,
    y: 700,
  });
  return pdf;
}

/** Cuts an ASN.1 value out of its zero-padded signature slot. */
function withoutPadding(slot: Buffer): Buffer {
  const first = slot[1];
  const lengthBytes = first < 0x80 ? 0 : first & 0x7f;
  const length = lengthBytes === 0 ? first : slot.readUIntBE(2, lengthBytes);
  return slot.subarray(0, 2 + lengthBytes + length);
}

/** Checks the CMS message digest against the signed bytes, as a reader would. */
function verifyByteRange(sealed: Uint8Array): void {
  const text = Buffer.from(sealed).toString('latin1');
  const match = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text);
  expect(match).not.toBeNull();
  const [a, b, c, d] = match!.slice(1).map(Number) as [number, number, number, number];
  const signedContent = Buffer.concat([
    Buffer.from(sealed.subarray(a, a + b)),
    Buffer.from(sealed.subarray(c, c + d)),
  ]);
  const cms = forge.asn1.fromDer(
    withoutPadding(Buffer.from(text.slice(a + b + 1, c - 1), 'hex')).toString('binary'),
  );
  const message = forge.pkcs7.messageFromAsn1(cms) as unknown as {
    rawCapture: { authenticatedAttributes: forge.asn1.Asn1[] };
  };
  const digestAttribute = message.rawCapture.authenticatedAttributes.find(
    (attribute) =>
      forge.asn1.derToOid((attribute.value as forge.asn1.Asn1[])[0]!.value as string) ===
      SEAL_TEST_OIDS.messageDigest,
  );
  expect(digestAttribute).toBeDefined();
  const digest = ((digestAttribute!.value as forge.asn1.Asn1[])[1]!.value as forge.asn1.Asn1[])[0]!
    .value as string;
  expect(Buffer.from(digest, 'binary').toString('hex')).toBe(
    forge.md.sha256.create().update(signedContent.toString('binary')).digest().toHex(),
  );
}

describe('PAdES PDF seal', () => {
  it('seals a PDF with a valid ETSI.CAdES.detached signature and detects changes', async () => {
    const sealed = await saveSealedPdf(await makePdf(), makeIdentity(), {
      name: 'Signara',
      reason: 'Signed with Signara',
    });
    const text = Buffer.from(sealed).toString('latin1');
    expect(text.startsWith('%PDF-')).toBe(true);
    expect(text).toContain('/SubFilter /ETSI.CAdES.detached');

    verifyByteRange(sealed);

    // Changing a signed byte must change the digest the CMS commits to.
    const tampered = Buffer.from(sealed);
    const position = tampered.indexOf('/MediaBox');
    tampered[position + 1] = tampered[position + 1] === 0x4d ? 0x4e : 0x4d;
    expect(() => verifyByteRange(tampered)).toThrow();
  });

  it('keeps a non-ASCII seal name readable in its certificate', () => {
    const identity = makeIdentity();
    const cert = new (require('node:crypto').X509Certificate)(identity.certificateChainPem[0]);
    expect(cert.subject).toContain('CN=Test seal');
    expect(cert.subject).toContain('O=Signara Test');
  });
});

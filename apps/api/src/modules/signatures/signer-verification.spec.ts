import {
  addSatisfiedMethod,
  checkAccessCode,
  checkEmailCode,
  emailCodeResendSeconds,
  generateEmailCode,
  hashAccessCode,
  hashAccessCodeAsync,
  hashEmailCode,
  isVerificationComplete,
  normalizeCode,
  requiredSignerChecks,
  satisfiedMethods,
} from './signer-verification';

describe('signer identity checks', () => {
  it('normalizes codes and stores access codes as salted scrypt hashes', () => {
    expect(normalizeCode('  ab 12-cd ')).toBe('AB12-CD');
    const hash = hashAccessCode('ab 12-cd');
    expect(hash).toMatch(/^scrypt\$/);
    expect(hash).not.toContain('AB12-CD');
    expect(checkAccessCode('AB12-CD', hash)).toBe(true);
    expect(checkAccessCode('ab12cd', hash)).toBe(false);
    expect(checkAccessCode('AB12-CD', 'not-a-hash')).toBe(false);
  });

  it('hashes access codes asynchronously for request creation', async () => {
    const hash = await hashAccessCodeAsync('ab 12-cd');
    expect(hash).toMatch(/^scrypt\$/);
    expect(checkAccessCode('AB12-CD', hash)).toBe(true);
    expect(checkAccessCode('AB12-CE', hash)).toBe(false);
  });

  it('emails six-digit codes and checks them with an HMAC, not a plain hash', () => {
    const code = generateEmailCode();
    expect(code).toMatch(/^\d{6}$/);
    const hash = hashEmailCode(code, 'secret-one');
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(checkEmailCode(code, hash, 'secret-one')).toBe(true);
    expect(checkEmailCode(code, hash, 'secret-two')).toBe(false);
    expect(checkEmailCode('000000' === code ? '111111' : '000000', hash, 'secret-one')).toBe(false);
  });

  it('lists the checks the sender asked for and whether all are satisfied', () => {
    expect(requiredSignerChecks(null)).toEqual([]);
    expect(requiredSignerChecks({ accessCodeHash: 'scrypt$a$b', requireEmailCode: true })).toEqual([
      'access_code',
      'email_code',
    ]);
    expect(isVerificationComplete(null)).toBe(true);
    expect(
      isVerificationComplete({
        accessCodeHash: 'scrypt$a$b',
        requireEmailCode: false,
        verifiedMethod: null,
      }),
    ).toBe(false);
    expect(
      isVerificationComplete({
        accessCodeHash: 'scrypt$a$b',
        requireEmailCode: true,
        verifiedMethod: 'access_code',
      }),
    ).toBe(false);
    const both = addSatisfiedMethod('access_code', 'email_code');
    expect(both).toBe('access_code,email_code');
    expect(satisfiedMethods(both)).toEqual(['access_code', 'email_code']);
    expect(
      isVerificationComplete({
        accessCodeHash: 'scrypt$a$b',
        requireEmailCode: true,
        verifiedMethod: both,
      }),
    ).toBe(true);
  });

  it('throttles email codes to one a minute', () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    expect(emailCodeResendSeconds(null, now)).toBe(0);
    expect(emailCodeResendSeconds(new Date(now.getTime() - 20_000), now)).toBe(40);
    expect(emailCodeResendSeconds(new Date(now.getTime() - 90_000), now)).toBe(0);
  });
});

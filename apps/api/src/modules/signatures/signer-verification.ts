import {
  createHmac,
  randomBytes,
  randomInt,
  scrypt as scryptCallback,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

/**
 * Signer identity checks, adapted from SignuDoc's signer-checks module (MIT
 * License, Copyright (c) 2026 Nyllon Software).
 *
 * A sender can ask a signer to prove more than holding the email link:
 *
 * - `access_code`: a code the sender hands over another way (by phone, in
 *   person). Stored as a slow, salted scrypt hash.
 * - `email_code`: a six-digit one-time code emailed when the signer opens the
 *   link, stored as an HMAC so a database read alone cannot recover it.
 */

export type VerificationMethod = 'access_code' | 'email_code';

export const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_RESEND_SECONDS = 60;
export const ACCESS_CODE_MAX_ATTEMPTS = 5;
export const ACCESS_CODE_LOCK_MS = 15 * 60 * 1000;
export const ACCESS_CODE_MIN_LENGTH = 6;
export const ACCESS_CODE_MAX_LENGTH = 64;

export interface SignerCheckState {
  accessCodeHash: string | null;
  accessCodeAttempts: number;
  accessCodeLockedUntil: Date | null;
  requireEmailCode: boolean;
  emailCodeHash: string | null;
  emailCodeExpiresAt: Date | null;
  emailCodeAttempts: number;
  emailCodeSentAt: Date | null;
  verifiedAt: Date | null;
  verifiedMethod: string | null;
}

/** Codes are compared without case or spaces; "ab 12-cd" and "AB12CD" match. */
export function normalizeCode(code: string): string {
  return code.trim().replace(/\s+/g, '').toUpperCase();
}

/** Access codes are short, so they are stored with a slow, salted hash. */
export function hashAccessCode(code: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(normalizeCode(code), salt, 32);

  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

/** Async variant for request creation, where many codes would block the event loop. */
export async function hashAccessCodeAsync(code: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(normalizeCode(code), salt, 32);

  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function checkAccessCode(code: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split('$');

  if (scheme !== 'scrypt' || !salt || !hash) {
    return false;
  }

  const expected = Buffer.from(hash, 'base64');
  const actual = scryptSync(normalizeCode(code), Buffer.from(salt, 'base64'), expected.length);

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** A fresh six-digit one-time code. */
export function generateEmailCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function hashEmailCode(code: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`email-code:${normalizeCode(code)}`)
    .digest('hex');
}

export function checkEmailCode(code: string, storedHash: string, secret: string): boolean {
  const actual = Buffer.from(hashEmailCode(code, secret), 'hex');
  const expected = Buffer.from(storedHash, 'hex');

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Checks a sender asked for on this signer, in a stable order. */
export function requiredSignerChecks(
  state: Pick<SignerCheckState, 'accessCodeHash' | 'requireEmailCode'> | null | undefined,
): VerificationMethod[] {
  if (!state) return [];
  return [
    ...(state.accessCodeHash ? (['access_code'] as const) : []),
    ...(state.requireEmailCode ? (['email_code'] as const) : []),
  ];
}

/** Methods recorded as satisfied on the signer, e.g. "access_code,email_code". */
export function satisfiedMethods(verifiedMethod: string | null | undefined): VerificationMethod[] {
  if (!verifiedMethod) return [];
  return verifiedMethod
    .split(',')
    .map((method) => method.trim())
    .filter(
      (method): method is VerificationMethod => method === 'access_code' || method === 'email_code',
    );
}

/**
 * Whether every required check has been satisfied. A signer with no checks
 * required is always verified; one who passed an old check before the sender
 * added another still has to pass the new one.
 */
export function isVerificationComplete(
  state:
    | Pick<SignerCheckState, 'accessCodeHash' | 'requireEmailCode' | 'verifiedMethod'>
    | null
    | undefined,
): boolean {
  const required = requiredSignerChecks(state);
  if (required.length === 0) return true;
  const satisfied = new Set(satisfiedMethods(state?.verifiedMethod));
  return required.every((method) => satisfied.has(method));
}

/** Merges newly passed methods into the recorded value, keeping earlier ones. */
export function addSatisfiedMethod(
  verifiedMethod: string | null | undefined,
  method: VerificationMethod,
): string {
  return [...new Set([...satisfiedMethods(verifiedMethod), method])].sort().join(',');
}

/** Seconds until another email code may be sent (0 when it may be sent now). */
export function emailCodeResendSeconds(sentAt: Date | null, now = new Date()): number {
  if (!sentAt) return 0;
  const elapsed = Math.floor((now.getTime() - sentAt.getTime()) / 1000);
  return Math.max(0, EMAIL_CODE_RESEND_SECONDS - elapsed);
}

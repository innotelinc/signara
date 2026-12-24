'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, FileText, Lock, Mail, PenLine, ShieldCheck, XCircle } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { Badge, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button, Spinner } from '@/components/ui/button';
import type { RequestField, SignerCheckMethod } from '@/lib/types';

interface VerificationInfo {
  required: SignerCheckMethod[];
  satisfied: SignerCheckMethod[];
  verified: boolean;
  emailCode: {
    sentAt: string | null;
    expiresAt: string | null;
    resendAfterSeconds: number;
  };
}

interface SigningSession {
  requestId: string;
  title: string;
  message: string | null;
  deadline: string | null;
  mode: 'SEQUENTIAL' | 'PARALLEL';
  allowsSigning: boolean;
  document: { id: string; fileName: string; downloadUrl: string | null };
  signer: {
    id: string;
    email: string;
    name: string | null;
    role: 'SIGNER' | 'APPROVER' | 'CC';
    status: string;
  };
  /**
   * The placed fields this signer must fill. Only this signer's — a placement
   * belongs to one signer by order, and the API never returns another's.
   */
  requestedFields: RequestField[];
  /**
   * The sending organization's identity (issue #87), or null/absent when it has
   * none — in which case the platform identity is used.
   */
  branding?: {
    displayName: string;
    tagline: string;
    logoUrl: string | null;
    primaryColor: string;
  } | null;
  /** Identity checks the sender set, and whether they are passed. */
  verification?: VerificationInfo;
}

type ActionResult =
  | { kind: 'signed'; completed: boolean; signedCopyUrl: string | null }
  | { kind: 'declined' }
  | null;

const SIGNATURE_LIKE: RequestField['type'][] = ['SIGNATURE', 'INITIAL'];

function label(field: RequestField): string {
  return field.name ?? field.type.replaceAll('_', ' ').toLowerCase();
}

function isEmpty(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  );
}

/** Options can arrive as a bare list or wrapped; both shapes are in the wild. */
function dropdownOptions(field: RequestField): string[] {
  const raw = field.options as unknown;
  if (Array.isArray(raw)) return raw.map((o) => String(o));
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const list = rec.choices ?? rec.options ?? rec.values;
    if (Array.isArray(list)) return list.map((o) => String(o));
  }
  return [];
}

function FieldInput({
  field,
  value,
  onChange,
  disabled,
}: {
  field: RequestField;
  value: unknown;
  onChange: (value: unknown) => void;
  disabled: boolean;
}) {
  const id = `field-${field.id}`;
  const common = { id, disabled, className: 'input', 'aria-required': field.isRequired };

  if (field.type === 'CHECKBOX') {
    return (
      <label htmlFor={id} className="flex items-center gap-2 text-sm">
        <input
          id={id}
          type="checkbox"
          disabled={disabled}
          className="h-4 w-4 rounded border-slate-300 text-primary-600"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label(field)}
        {field.isRequired && <span className="text-red-500">*</span>}
      </label>
    );
  }

  if (field.type === 'DROPDOWN') {
    const options = dropdownOptions(field);
    return (
      <select
        {...common}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Select…</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }

  if (field.type === 'ADDRESS') {
    return (
      <textarea
        {...common}
        rows={3}
        value={typeof value === 'string' ? value : ''}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  if (field.type === 'ATTACHMENT') {
    // Uploading a file *into a request* is not a supported path yet; saying so is
    // better than a picker that appears to attach something and records nothing.
    return (
      <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
        This template asks for an attachment, which this signing room cannot collect yet. Ask the
        sender to resend without it.
      </p>
    );
  }

  let type = 'text';
  if (field.type === 'DATE') type = 'date';
  else if (field.type === 'EMAIL') type = 'email';
  else if (field.type === 'PHONE') type = 'tel';

  return (
    <input
      {...common}
      type={type}
      value={typeof value === 'string' ? value : ''}
      placeholder={SIGNATURE_LIKE.includes(field.type) ? 'Type your full name' : undefined}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/**
 * Freehand signature pad. Draws on a fixed-size canvas and hands the parent a
 * PNG data URL once there is ink on it; the API stores the image in object
 * storage and links it to the signature record.
 */
function SignaturePad({
  disabled,
  onChange,
}: {
  disabled: boolean;
  onChange: (dataUrl: string | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const hasInk = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.lineWidth = 2.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#0f172a';
  }, []);

  function point(event: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    };
  }

  function start(event: React.PointerEvent<HTMLCanvasElement>) {
    if (disabled) return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* pointer capture is a nicety; drawing still works without it */
    }
    drawing.current = true;
    const p = point(event);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
  }

  function move(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const p = point(event);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    hasInk.current = true;
  }

  function end() {
    if (!drawing.current) return;
    drawing.current = false;
    const canvas = canvasRef.current;
    if (canvas && hasInk.current) onChange(canvas.toDataURL('image/png'));
  }

  function clear() {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    hasInk.current = false;
    onChange(null);
  }

  return (
    <div>
      <canvas
        ref={canvasRef}
        width={560}
        height={180}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
        onPointerLeave={end}
        className="h-auto w-full touch-none rounded-lg border border-dashed border-slate-300 bg-white"
        aria-label="Draw your signature"
      />
      <div className="mt-2 flex items-center justify-between gap-3">
        <p className="text-xs text-slate-400">
          Draw your signature above with a mouse, finger or stylus.
        </p>
        <button
          type="button"
          onClick={clear}
          disabled={disabled}
          className="text-xs font-medium text-slate-500 hover:text-slate-700 disabled:opacity-50"
        >
          Clear
        </button>
      </div>
    </div>
  );
}

/**
 * Public signing room. The URL token is the credential — this page performs
 * no authentication itself; the API resolves and records the session.
 */
export function SigningRoom({ token }: { token: string }) {
  const [session, setSession] = useState<SigningSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<string | null>(null);
  const [result, setResult] = useState<ActionResult>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [signatureMode, setSignatureMode] = useState<'TYPED' | 'DRAWN'>('TYPED');
  const [typedName, setTypedName] = useState('');
  const [drawnDataUrl, setDrawnDataUrl] = useState<string | null>(null);
  const [consent, setConsent] = useState(false);
  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [accessCode, setAccessCode] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [emailResendIn, setEmailResendIn] = useState(0);

  const load = useCallback(async () => {
    try {
      const data = await api.get<SigningSession>(
        `/api/v1/signatures/public/${encodeURIComponent(token)}`,
      );
      setSession(data);
      setEmailResendIn(data.verification?.emailCode.resendAfterSeconds ?? 0);
      setTypedName((prev) => prev || data.signer.name || '');
      // A placement that already carries a value was filled in an earlier visit
      // that did not complete; the room opens on what they answered, not blank.
      const existing: Record<string, unknown> = {};
      for (const field of data.requestedFields ?? []) {
        if (!isEmpty(field.value)) existing[field.id] = field.value;
      }
      setValues(existing);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to open signing session');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (emailResendIn <= 0) return;
    const timer = setTimeout(() => setEmailResendIn((n) => Math.max(0, n - 1)), 1000);
    return () => clearTimeout(timer);
  }, [emailResendIn]);

  const base = `/api/v1/signatures/public/${encodeURIComponent(token)}`;

  async function sendEmailCode() {
    setAction('send-code');
    setError(null);
    try {
      const response = await api.post<{ resendAfterSeconds: number }>(
        `${base}/verification/email-code`,
        {},
      );
      setEmailResendIn(response.resendAfterSeconds);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send the code');
    } finally {
      setAction(null);
    }
  }

  async function submitEmailCode() {
    setAction('verify-email');
    setError(null);
    try {
      await api.post(`${base}/verification/email-code/verify`, { code: emailCode.trim() });
      setEmailCode('');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not verify the code');
    } finally {
      setAction(null);
    }
  }

  async function submitAccessCode() {
    setAction('verify-access');
    setError(null);
    try {
      await api.post(`${base}/verification/access-code/verify`, { code: accessCode.trim() });
      setAccessCode('');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not verify the access code');
    } finally {
      setAction(null);
    }
  }

  const fields = session?.requestedFields ?? [];
  const missing = fields.filter((f) => f.isRequired && isEmpty(values[f.id]));
  const canSign = fields.length === 0 || missing.length === 0;
  const signatureReady =
    signatureMode === 'TYPED' ? typedName.trim().length >= 2 : drawnDataUrl !== null;

  async function sign() {
    setAction('sign');
    setError(null);
    try {
      const payload = fields
        .filter((f) => !isEmpty(values[f.id]))
        .map((f) => ({ id: f.id, value: values[f.id] }));
      const response = await api.post<{
        completed?: boolean;
        signedCopyUrl?: string | null;
      }>(`${base}/sign`, {
        type: signatureMode,
        consent: true,
        consentVersion: 'esign-v1',
        ...(signatureMode === 'DRAWN' && drawnDataUrl ? { signatureData: drawnDataUrl } : {}),
        ...(payload.length ? { fields: payload } : {}),
      });
      setResult({
        kind: 'signed',
        completed: Boolean(response.completed),
        signedCopyUrl: response.signedCopyUrl ?? null,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to record signature');
    } finally {
      setAction(null);
    }
  }

  async function decline() {
    setAction('decline');
    setError(null);
    try {
      await api.post(
        `${base}/decline`,
        declineReason.trim() ? { reason: declineReason.trim() } : {},
      );
      setResult({ kind: 'declined' });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to record decline');
    } finally {
      setAction(null);
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50">
        <Spinner className="h-8 w-8 text-primary-500" />
      </div>
    );
  }

  if (error && !session) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
        <Card className="w-full max-w-md">
          <CardContent className="py-10 text-center">
            <p className="text-sm text-red-600">{error}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (result || !session) {
    const declined = result?.kind === 'declined';
    const signed = result?.kind === 'signed' ? result : null;
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4">
        <Card className="w-full max-w-md">
          <CardContent className="py-10 text-center">
            {declined ? (
              <>
                <XCircle className="mx-auto mb-4 h-12 w-12 text-amber-500" />
                <h1 className="text-xl font-semibold">Document declined</h1>
                <p className="mt-2 text-sm text-slate-500">
                  Your decline has been recorded and the sender has been notified through the audit
                  trail.
                </p>
              </>
            ) : (
              <>
                <ShieldCheck className="mx-auto mb-4 h-12 w-12 text-accent-500" />
                <h1 className="text-xl font-semibold">Thank you</h1>
                <p className="mt-2 text-sm text-slate-500">
                  {signed?.completed
                    ? 'Your signature has been recorded and all parties have signed. A sealed copy of the signed document is ready.'
                    : 'Your signature has been recorded. The sender will let you know when the document is complete.'}
                </p>
                {signed?.signedCopyUrl && (
                  <a
                    href={signed.signedCopyUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="btn-primary mt-6"
                  >
                    <FileText className="h-4 w-4" />
                    Download signed copy
                  </a>
                )}
                <p className="mt-4 text-xs text-slate-400">
                  The sender can also send you the sealed signed copy and audit certificate.
                </p>
              </>
            )}
            <div className="mt-6">
              <Link href="/verify" className="text-sm font-medium text-primary-600 hover:underline">
                Verify a signed document
              </Link>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const brand = session.branding;
  const verification = session.verification;
  const needsVerification = Boolean(verification && !verification.verified);
  const remaining = (verification?.required ?? []).filter(
    (method) => !(verification?.satisfied ?? []).includes(method),
  );
  const emailCodeSent = Boolean(verification?.emailCode.sentAt);
  const isCopyOnly = session.signer.role === 'CC';

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-10">
      <div className="w-full max-w-lg">
        {brand && (
          <div className="mb-4 flex items-center justify-center gap-2">
            {brand.logoUrl && (
              // A tenant logo is an arbitrary remote URL, so next/image's static
              // allow-list cannot cover it; a plain img is the honest choice.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={brand.logoUrl}
                alt=""
                referrerPolicy="no-referrer"
                className="h-7 w-7 rounded object-contain"
              />
            )}
            <span className="text-lg font-semibold text-slate-700">{brand.displayName}</span>
            {brand.tagline && <span className="text-xs text-slate-400">{brand.tagline}</span>}
          </div>
        )}
        <Card className="w-full">
          <CardHeader>
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary-50">
                <FileText className="h-5 w-5 text-primary-600" />
              </span>
              <div>
                <CardTitle>{session.title}</CardTitle>
                <p className="text-xs text-slate-500">
                  For {session.signer.name ?? session.signer.email} · {session.signer.role}
                </p>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            {needsVerification ? (
              <div className="space-y-4">
                <div className="rounded-lg border border-primary-200 bg-primary-50 px-4 py-3">
                  <p className="flex items-center gap-2 text-sm font-medium text-primary-900">
                    <Lock className="h-4 w-4" />
                    Verify your identity to open this document
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-primary-800">
                    The sender requires{' '}
                    {remaining.length > 1 ? 'two identity checks' : 'an identity check'} before you
                    can view or sign <strong>{session.title}</strong>.
                  </p>
                </div>

                {remaining.includes('access_code') && (
                  <form
                    className="space-y-2 rounded-lg border border-slate-200 px-4 py-4"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitAccessCode();
                    }}
                  >
                    <label className="label" htmlFor="access-code">
                      Access code
                    </label>
                    <p className="text-xs text-slate-500">
                      Enter the code the sender gave you. It is not in the invitation email.
                    </p>
                    <div className="flex gap-2">
                      <input
                        id="access-code"
                        className="input"
                        autoComplete="off"
                        placeholder="Access code"
                        value={accessCode}
                        onChange={(e) => setAccessCode(e.target.value)}
                        disabled={action !== null}
                      />
                      <Button
                        type="submit"
                        loading={action === 'verify-access'}
                        disabled={action !== null || accessCode.trim().length === 0}
                      >
                        Unlock
                      </Button>
                    </div>
                  </form>
                )}

                {remaining.includes('email_code') && (
                  <div className="space-y-2 rounded-lg border border-slate-200 px-4 py-4">
                    <p className="label">Email code</p>
                    <p className="text-xs text-slate-500">
                      We will email a 6-digit code to <strong>{session.signer.email}</strong>.
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="outline"
                        onClick={() => void sendEmailCode()}
                        loading={action === 'send-code'}
                        disabled={action !== null || emailResendIn > 0}
                      >
                        <Mail className="h-4 w-4" />
                        {emailResendIn > 0
                          ? `Resend in ${emailResendIn}s`
                          : emailCodeSent
                            ? 'Send a new code'
                            : 'Email me a code'}
                      </Button>
                    </div>
                    {emailCodeSent && (
                      <form
                        className="flex gap-2 pt-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void submitEmailCode();
                        }}
                      >
                        <input
                          className="input"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={6}
                          placeholder="6-digit code"
                          aria-label="Email verification code"
                          value={emailCode}
                          onChange={(e) => setEmailCode(e.target.value)}
                          disabled={action !== null}
                        />
                        <Button
                          type="submit"
                          loading={action === 'verify-email'}
                          disabled={action !== null || emailCode.trim().length !== 6}
                        >
                          Verify
                        </Button>
                      </form>
                    )}
                  </div>
                )}

                {error && <p className="text-sm text-red-600">{error}</p>}
                <div className="flex items-center gap-2 pt-1 text-xs text-slate-400">
                  <ShieldCheck className="h-4 w-4" />
                  The document stays locked until every check passes. Powered by{' '}
                  {brand?.displayName ?? 'Signara'}.
                </div>
              </div>
            ) : session.signer.status === 'SIGNED' ? (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">
                You have already signed this document.
              </div>
            ) : (
              <>
                {verification && verification.required.length > 0 && (
                  <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-700">
                    <CheckCircle2 className="h-4 w-4" />
                    Identity verified
                  </div>
                )}
                {session.allowsSigning ? null : (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-700">
                    This request is in sequential order — you can review, but signing unlocks once
                    it is your turn.
                  </div>
                )}
                {session.message && (
                  <blockquote className="rounded-lg border-l-4 border-primary-500 bg-slate-50 px-4 py-3 text-sm text-slate-600">
                    {session.message}
                  </blockquote>
                )}
                {session.deadline && (
                  <p className="text-xs text-slate-500">
                    Deadline: {new Date(session.deadline).toLocaleString()}
                  </p>
                )}
                <div className="flex items-center justify-between rounded-lg border border-slate-200 px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{session.document.fileName}</p>
                    <p className="text-xs text-slate-500">PDF · securely stored by the sender</p>
                  </div>
                  {session.document.downloadUrl ? (
                    <a
                      href={session.document.downloadUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="btn-outline"
                    >
                      View
                    </a>
                  ) : (
                    <Badge tone="gray">Locked</Badge>
                  )}
                </div>

                {fields.length > 0 && (
                  <div className="space-y-3 rounded-lg border border-slate-200 px-4 py-4">
                    <div className="flex items-center gap-2">
                      <PenLine className="h-4 w-4 text-primary-600" />
                      <p className="text-sm font-medium">Complete these fields</p>
                      <Badge tone={canSign ? 'green' : 'amber'}>
                        {fields.length - missing.length}/{fields.length}
                      </Badge>
                    </div>
                    {fields.map((field) => (
                      <div key={field.id} className="space-y-1">
                        {field.type !== 'CHECKBOX' && (
                          <label className="label" htmlFor={`field-${field.id}`}>
                            {label(field)}
                            {field.isRequired && <span className="ml-1 text-red-500">*</span>}
                            <span className="ml-1 text-xs font-normal text-slate-400">
                              page {field.pageNumber}
                            </span>
                          </label>
                        )}
                        <FieldInput
                          field={field}
                          value={values[field.id]}
                          disabled={!session.allowsSigning || action !== null}
                          onChange={(value) =>
                            setValues((prev) => ({ ...prev, [field.id]: value }))
                          }
                        />
                      </div>
                    ))}
                    {missing.length > 0 && (
                      <p className="text-xs text-amber-700">
                        Still required: {missing.map(label).join(', ')}
                      </p>
                    )}
                  </div>
                )}

                {isCopyOnly ? (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
                    You are receiving a copy of this document. No signature is needed from you.
                  </div>
                ) : (
                  <div className="space-y-3 rounded-lg border border-slate-200 px-4 py-4">
                    <div className="flex items-center justify-between gap-2">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        <PenLine className="h-4 w-4 text-primary-600" />
                        Your signature
                      </p>
                      <div
                        className="flex rounded-lg border border-slate-200 p-0.5 text-xs"
                        role="tablist"
                        aria-label="Signature type"
                      >
                        {(['TYPED', 'DRAWN'] as const).map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            role="tab"
                            aria-selected={signatureMode === mode}
                            onClick={() => setSignatureMode(mode)}
                            disabled={action !== null}
                            className={cn(
                              'rounded-md px-3 py-1 font-medium transition-colors',
                              signatureMode === mode
                                ? 'bg-primary-500 text-white'
                                : 'text-slate-600 hover:bg-slate-100',
                            )}
                          >
                            {mode === 'TYPED' ? 'Type' : 'Draw'}
                          </button>
                        ))}
                      </div>
                    </div>

                    {signatureMode === 'TYPED' ? (
                      <div className="space-y-1">
                        <label className="label" htmlFor="typed-signature">
                          Type your full name
                        </label>
                        <input
                          id="typed-signature"
                          className="input"
                          placeholder="Your full name"
                          value={typedName}
                          onChange={(e) => setTypedName(e.target.value)}
                          disabled={!session.allowsSigning || action !== null}
                        />
                        {typedName.trim().length > 0 && (
                          <p
                            className="rounded-lg bg-slate-50 px-3 py-2 text-2xl text-ink-900"
                            style={{ fontFamily: 'cursive' }}
                            aria-hidden
                          >
                            {typedName}
                          </p>
                        )}
                      </div>
                    ) : (
                      <SignaturePad
                        disabled={!session.allowsSigning || action !== null}
                        onChange={setDrawnDataUrl}
                      />
                    )}

                    <label className="flex items-start gap-2 text-xs leading-relaxed text-slate-600">
                      <input
                        type="checkbox"
                        className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-primary-600"
                        checked={consent}
                        onChange={(e) => setConsent(e.target.checked)}
                        disabled={!session.allowsSigning || action !== null}
                      />
                      <span>
                        I agree to use electronic records and signatures for this document. I
                        understand I can ask the sender for a paper copy.
                      </span>
                    </label>
                  </div>
                )}

                {declineOpen && (
                  <div className="space-y-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3">
                    <label className="label" htmlFor="decline-reason">
                      Reason for declining (optional)
                    </label>
                    <textarea
                      id="decline-reason"
                      className="input"
                      rows={2}
                      placeholder="Tell the sender why you cannot sign…"
                      value={declineReason}
                      onChange={(e) => setDeclineReason(e.target.value)}
                      disabled={action !== null}
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setDeclineOpen(false)}
                        disabled={action !== null}
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => void decline()}
                        loading={action === 'decline'}
                      >
                        Confirm decline
                      </Button>
                    </div>
                  </div>
                )}

                {error && <p className="text-sm text-red-600">{error}</p>}

                <div className="flex items-center justify-between gap-3 pt-2">
                  <Button
                    variant="danger"
                    onClick={() => setDeclineOpen(true)}
                    disabled={action !== null || !session.allowsSigning || declineOpen}
                  >
                    Decline
                  </Button>
                  {isCopyOnly ? (
                    <span className="text-xs text-slate-400">No signature needed</span>
                  ) : (
                    <Button
                      onClick={sign}
                      loading={action === 'sign'}
                      disabled={
                        action !== null ||
                        !session.allowsSigning ||
                        !canSign ||
                        !consent ||
                        !signatureReady
                      }
                    >
                      Sign document
                    </Button>
                  )}
                </div>
                {!isCopyOnly && session.allowsSigning && (!consent || !signatureReady) && (
                  <p className="text-right text-xs text-slate-400">
                    {!signatureReady
                      ? signatureMode === 'TYPED'
                        ? 'Type your full name to add your signature.'
                        : 'Draw your signature above.'
                      : 'Confirm your consent to sign.'}
                  </p>
                )}
              </>
            )}
            <div className="flex items-center gap-2 pt-2 text-xs text-slate-400">
              <ShieldCheck className="h-4 w-4" />
              Your IP address, timestamp, browser, and the values you complete are recorded to the
              audit trail. Powered by {brand?.displayName ?? 'Signara'}.
            </div>
          </CardContent>
        </Card>
        <p className="mt-4 text-center text-xs text-slate-400">
          <Link href="/verify" className="hover:text-slate-600 hover:underline">
            Verify a signed document
          </Link>
        </p>
      </div>
    </div>
  );
}

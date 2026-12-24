'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  CheckCircle2,
  Copy,
  Download,
  FileSignature,
  FileText,
  KeyRound,
  Mail,
  Pencil,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { Badge } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import type { RequestDetail, RequestSigner } from '@/lib/types';

const SIGNER_STATUS_TONE: Record<string, 'gray' | 'green' | 'blue' | 'amber' | 'red'> = {
  PENDING: 'gray',
  INVITED: 'blue',
  VIEWED: 'amber',
  SIGNED: 'green',
  DECLINED: 'red',
  EXPIRED: 'red',
};

function methodDone(verifiedMethod: string | null | undefined, method: string): boolean {
  return (verifiedMethod ?? '')
    .split(',')
    .map((value) => value.trim())
    .includes(method);
}

/**
 * Expanded view of one signing request on the document page: signer identity
 * checks and corrections, sealed artifacts, audit-chain check, re-seal, copy
 * into a new request, save as a template, and reminders.
 */
export function RequestPanel({
  requestId,
  onChanged,
  onCopied,
}: {
  requestId: string;
  onChanged: () => void;
  onCopied: (newRequestId: string) => void;
}) {
  const [detail, setDetail] = useState<RequestDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editEmail, setEditEmail] = useState('');
  const [editName, setEditName] = useState('');

  const load = useCallback(
    async (announce = false) => {
      if (announce) setBusy('verify');
      try {
        setError(null);
        const result = await api.get<RequestDetail>(`/api/v1/signatures/requests/${requestId}`);
        setDetail(result);
        if (announce) {
          setNotice(
            result.auditIntegrity.ok
              ? `Audit trail intact: ${result.auditIntegrity.chainedEvents} event(s) verified against their SHA-256 hash chain.`
              : `Audit trail mismatch at event #${result.auditIntegrity.brokenAtSequence ?? '?'}. Treat this record as suspect.`,
          );
        }
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Could not load the signing request');
      } finally {
        setLoading(false);
        if (announce) setBusy(null);
      }
    },
    [requestId],
  );

  useEffect(() => {
    setLoading(true);
    setDetail(null);
    setEditingId(null);
    setError(null);
    setNotice(null);
    void load();
  }, [load]);

  async function run(key: string, work: () => Promise<void>) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Action failed');
    } finally {
      setBusy(null);
    }
  }

  async function download(artifact: 'signed' | 'certificate') {
    await run(`dl-${artifact}`, async () => {
      const response = await api.get<{ url: string }>(
        `/api/v1/signatures/requests/${requestId}/download?artifact=${artifact}`,
      );
      window.open(response.url, '_blank', 'noopener,noreferrer');
    });
  }

  async function remind() {
    await run('remind', async () => {
      const response = await api.post<{ enqueued?: number }>(
        `/api/v1/signatures/requests/${requestId}/remind`,
        {},
      );
      setNotice(
        typeof response.enqueued === 'number'
          ? `Reminder queued for ${response.enqueued} signer(s).`
          : 'Reminder queued.',
      );
    });
  }

  async function finalize() {
    await run('finalize', async () => {
      const response = await api.post<{
        success: boolean;
        sealedPdfSha256: string | null;
        evidenceSha256: string;
      }>(`/api/v1/signatures/requests/${requestId}/finalize`, {});
      await load();
      onChanged();
      setNotice(
        response.sealedPdfSha256
          ? `Sealed. Signed copy SHA-256 starts with ${response.sealedPdfSha256.slice(0, 16)}…`
          : `Audit certificate issued (SHA-256 starts with ${response.evidenceSha256.slice(0, 16)}…). The document itself could not be sealed as a PDF.`,
      );
    });
  }

  async function copyRequest() {
    if (
      !window.confirm(
        'Copy this request into a new one? The same signers, order, message, and fields are used. Field values are cleared and fresh signing links are sent.',
      )
    ) {
      return;
    }
    await run('copy', async () => {
      const created = await api.post<{ id: string }>(
        `/api/v1/signatures/requests/${requestId}/copy`,
        { sendInvites: true },
      );
      onChanged();
      onCopied(created.id);
    });
  }

  async function saveAsTemplate() {
    await run('template', async () => {
      const template = await api.post<{ name: string }>(
        `/api/v1/templates/from-request/${requestId}`,
        {},
      );
      setNotice(
        `Saved as template “${template.name}”. It keeps the signer order and placed fields, with no names or values.`,
      );
    });
  }

  function startEdit(signer: RequestSigner) {
    setEditingId(signer.id);
    setEditEmail(signer.email);
    setEditName(signer.name ?? '');
    setNotice(null);
    setError(null);
  }

  async function saveSigner(signerId: string) {
    await run(`save-${signerId}`, async () => {
      const result = await api.patch<{ changed: boolean }>(
        `/api/v1/signatures/requests/${requestId}/signers/${signerId}`,
        { email: editEmail.trim(), name: editName.trim() },
      );
      setEditingId(null);
      await load();
      if (result.changed) {
        onChanged();
        setNotice(
          'Signer updated. If the email changed, the old signing link stopped working and a fresh invitation was sent.',
        );
      } else {
        setNotice('No changes to save.');
      }
    });
  }

  if (loading) {
    return (
      <div className="border-t border-slate-100 bg-slate-50 px-5 py-6 text-center text-xs text-slate-500">
        Loading request details…
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="border-t border-slate-100 bg-slate-50 px-5 py-4 text-xs text-red-600">
        {error ?? 'Request not found.'}
      </div>
    );
  }

  const active = detail.status === 'AWAITING_SIGNATURE' || detail.status === 'IN_PROGRESS';
  const completed = detail.status === 'COMPLETED';
  const nonCc = detail.signers.filter((signer) => signer.role !== 'CC');

  return (
    <div className="space-y-4 border-t border-slate-100 bg-slate-50 px-5 py-4">
      {/* Signers and identity checks */}
      <div>
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
          Signers and identity checks
        </p>
        <ul className="mt-2 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
          {detail.signers.map((signer) => {
            const verification = signer.verification;
            const accessDone = methodDone(verification?.verifiedMethod, 'access_code');
            const emailDone = methodDone(verification?.verifiedMethod, 'email_code');
            const canEdit = active && signer.status !== 'SIGNED' && signer.status !== 'DECLINED';
            const editing = editingId === signer.id;
            return (
              <li key={signer.id} className="px-4 py-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {signer.name ? `${signer.name} ` : ''}
                      <span className="font-normal text-slate-500">{signer.email}</span>
                    </p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <Badge tone={SIGNER_STATUS_TONE[signer.status] ?? 'gray'}>
                        {signer.status.toLowerCase()}
                      </Badge>
                      {signer.role !== 'SIGNER' && (
                        <Badge tone="gray">{signer.role.toLowerCase()}</Badge>
                      )}
                      {signer.role === 'CC' ? (
                        <span className="text-[11px] text-slate-400">Receives a copy</span>
                      ) : verification?.accessCodeRequired || verification?.emailCodeRequired ? (
                        <>
                          {verification.accessCodeRequired && (
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                                accessDone
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-amber-50 text-amber-700',
                              )}
                            >
                              <KeyRound className="h-3 w-3" />
                              Access code {accessDone ? 'passed' : 'required'}
                            </span>
                          )}
                          {verification.emailCodeRequired && (
                            <span
                              className={cn(
                                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                                emailDone
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-amber-50 text-amber-700',
                              )}
                            >
                              <Mail className="h-3 w-3" />
                              Email code {emailDone ? 'passed' : 'required'}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="text-[11px] text-slate-400">No identity checks</span>
                      )}
                    </div>
                  </div>
                  {canEdit && !editing && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => startEdit(signer)}
                      disabled={busy !== null}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      Edit email or name
                    </Button>
                  )}
                </div>

                {editing && (
                  <div className="mt-3 flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <div className="min-w-[10rem] flex-1">
                      <label className="label text-xs" htmlFor={`edit-name-${signer.id}`}>
                        Name
                      </label>
                      <input
                        id={`edit-name-${signer.id}`}
                        className="input h-8 text-xs"
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        disabled={busy !== null}
                      />
                    </div>
                    <div className="min-w-[12rem] flex-1">
                      <label className="label text-xs" htmlFor={`edit-email-${signer.id}`}>
                        Email
                      </label>
                      <input
                        id={`edit-email-${signer.id}`}
                        type="email"
                        className="input h-8 text-xs"
                        value={editEmail}
                        onChange={(e) => setEditEmail(e.target.value)}
                        disabled={busy !== null}
                      />
                    </div>
                    <Button
                      size="sm"
                      onClick={() => void saveSigner(signer.id)}
                      loading={busy === `save-${signer.id}`}
                      disabled={busy !== null}
                    >
                      Save
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setEditingId(null)}
                      disabled={busy !== null}
                    >
                      Cancel
                    </Button>
                    <p className="w-full text-[11px] leading-relaxed text-slate-500">
                      A changed email gets a new signing link, resets passed identity checks, and
                      sends a fresh invitation. The change is written to the audit trail.
                    </p>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      {/* Audit chain */}
      <div
        className={cn(
          'rounded-lg border px-3 py-2.5 text-xs',
          detail.auditIntegrity.ok
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
            : 'border-red-200 bg-red-50 text-red-700',
        )}
      >
        <p className="flex items-center gap-1.5 font-medium">
          {detail.auditIntegrity.ok ? (
            <ShieldCheck className="h-4 w-4" />
          ) : (
            <ShieldAlert className="h-4 w-4" />
          )}
          {detail.auditIntegrity.ok
            ? 'Audit trail intact'
            : detail.auditIntegrity.reason === 'anchor_mismatch'
              ? 'Audit trail no longer matches the sealed copy'
              : `Audit trail mismatch at event #${detail.auditIntegrity.brokenAtSequence ?? '?'}`}
        </p>
        <p className="mt-1 leading-relaxed">
          {detail.auditIntegrity.ok
            ? `${detail.auditIntegrity.chainedEvents} event(s) hash-chained with ${
                detail.auditIntegrity.algorithm
              }.${detail.auditIntegrity.legacyEvents ? ` ${detail.auditIntegrity.legacyEvents} older event(s) predate the chain.` : ''}`
            : detail.auditIntegrity.reason === 'anchor_mismatch'
              ? 'The remaining events form a valid chain, but it does not match the head and fingerprint anchored when the document was sealed. Events were likely removed, added, or rewritten afterward. Treat this record as suspect.'
              : 'A recorded event no longer matches its hash. Treat this record as suspect and review the audit events.'}
        </p>
        {detail.auditIntegrity.ok && detail.auditIntegrity.headHash && (
          <p className="mt-1 break-all font-mono text-[10px] opacity-80">
            Chain head: {detail.auditIntegrity.headHash}
          </p>
        )}
      </div>

      {/* Sealed copies */}
      {completed && (
        <div className="rounded-lg border border-slate-200 bg-white px-3 py-3">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
            Sealed copies
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {detail.sealedPdfSha256 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void download('signed')}
                loading={busy === 'dl-signed'}
                disabled={busy !== null}
              >
                <Download className="h-4 w-4" />
                Signed copy
              </Button>
            )}
            {detail.evidenceSha256 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => void download('certificate')}
                loading={busy === 'dl-certificate'}
                disabled={busy !== null}
              >
                <FileText className="h-4 w-4" />
                Audit certificate
              </Button>
            )}
            {!detail.sealedPdfSha256 && !detail.evidenceSha256 && (
              <span className="text-xs text-slate-500">
                Not sealed yet. Use “Seal now” below to try again.
              </span>
            )}
          </div>
          {detail.sealedPdfSha256 && (
            <p className="mt-2 break-all font-mono text-[10px] text-slate-400">
              Signed copy SHA-256: {detail.sealedPdfSha256}
            </p>
          )}
          {detail.evidenceSha256 && (
            <p className="mt-1 break-all font-mono text-[10px] text-slate-400">
              Certificate SHA-256: {detail.evidenceSha256}
            </p>
          )}
          <p className="mt-2 text-[11px] text-slate-400">
            Anyone can check these hashes on the{' '}
            <Link href="/verify" className="text-primary-600 hover:underline">
              Verify a document
            </Link>{' '}
            page. The files are signed with the organization’s seal certificate; any change to a
            file breaks its seal.
          </p>
        </div>
      )}

      {/* Actions */}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void load(true)}
          loading={busy === 'verify'}
          disabled={busy !== null}
        >
          <ShieldCheck className="h-4 w-4" />
          Verify audit trail
        </Button>
        {active && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void remind()}
            loading={busy === 'remind'}
            disabled={busy !== null}
          >
            <Mail className="h-4 w-4" />
            Send reminder
          </Button>
        )}
        {completed && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void finalize()}
            loading={busy === 'finalize'}
            disabled={busy !== null}
          >
            <RefreshCw className="h-4 w-4" />
            {detail.sealedPdfSha256 ? 'Re-seal' : 'Seal now'}
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          onClick={() => void copyRequest()}
          loading={busy === 'copy'}
          disabled={busy !== null}
        >
          <Copy className="h-4 w-4" />
          Copy to new request
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void saveAsTemplate()}
          loading={busy === 'template'}
          disabled={busy !== null}
        >
          <FileSignature className="h-4 w-4" />
          Save as template
        </Button>
      </div>

      {notice && (
        <p className="flex items-start gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {notice}
        </p>
      )}
      {error && (
        <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </p>
      )}
      {nonCc.length === 0 && (
        <p className="text-[11px] text-slate-400">This request has no signers to notify.</p>
      )}
    </div>
  );
}

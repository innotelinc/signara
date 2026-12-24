'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  CheckCircle2,
  FileCheck2,
  FileUp,
  PenLine,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { Badge, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import type { VerifyResult } from '@/lib/types';

const FILE_KIND_LABEL: Record<'signed-document' | 'certificate', string> = {
  'signed-document': 'Sealed signed document',
  certificate: 'Audit certificate',
};

async function sha256Hex(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function HashRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1 border-t border-slate-100 py-3 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <dt className="shrink-0 text-slate-500">{label}</dt>
      <dd className="break-all font-mono text-xs text-ink-900">{value}</dd>
    </div>
  );
}

/**
 * Public verification page. A holder of a finished PDF or audit certificate
 * hashes the file (in the browser, or by pasting the hash) and asks the API
 * whether this deployment sealed that exact file. Nothing about the file is
 * uploaded — only its SHA-256.
 */
export function VerifyClient() {
  const [hash, setHash] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [hashing, setHashing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<VerifyResult | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const normalized = hash.trim().toLowerCase();
  const looksLikeHash = /^[a-f0-9]{64}$/.test(normalized);

  async function verify(candidate: string) {
    const value = candidate.trim().toLowerCase();
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const response = await api.post<VerifyResult>(
        '/api/v1/verify',
        { hash: value },
        { retry: false },
      );
      setResult(response);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Verification failed. Try again.');
    } finally {
      setLoading(false);
    }
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setFileName(file.name);
    setError(null);
    setResult(null);
    if (!(globalThis.crypto && 'subtle' in globalThis.crypto)) {
      setError(
        'This browser cannot hash files here. Open the site over HTTPS or paste the SHA-256 hash.',
      );
      return;
    }
    setHashing(true);
    try {
      const digest = await sha256Hex(file);
      setHash(digest);
      await verify(digest);
    } catch {
      setError('Could not read that file. Try again or paste its SHA-256 hash.');
    } finally {
      setHashing(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  const busy = loading || hashing;

  return (
    <div className="flex min-h-screen flex-col bg-slate-50 text-ink-900">
      <header className="border-b border-slate-100 bg-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-6 py-4">
          <Link href="/" className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary-500 shadow-sm">
              <PenLine className="h-5 w-5 text-white" />
            </span>
            <span className="text-lg font-bold tracking-tight">Signara</span>
          </Link>
          <Link
            href="/"
            className="inline-flex items-center gap-1 text-sm font-medium text-slate-600 hover:text-ink-900"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to home
          </Link>
        </div>
      </header>

      <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-12">
        <div className="mb-8 text-center">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-primary-50">
            <ShieldCheck className="h-6 w-6 text-primary-600" />
          </span>
          <h1 className="mt-4 text-3xl font-bold tracking-tight">Verify a document</h1>
          <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-slate-600">
            Check that a signed PDF or audit certificate is the exact file Signara sealed. Choose a
            file to hash it in your browser, or paste its SHA-256 hash. The file itself never leaves
            your device.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Search className="h-4 w-4" />
              Check a file or hash
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <input
                ref={fileInput}
                type="file"
                accept=".pdf,application/pdf"
                className="hidden"
                onChange={(e) => void onFile(e.target.files?.[0])}
              />
              <Button
                variant="outline"
                onClick={() => fileInput.current?.click()}
                loading={hashing}
                disabled={busy}
                className="w-full sm:w-auto"
              >
                <FileUp className="h-4 w-4" />
                Choose a PDF or certificate file
              </Button>
              {fileName && (
                <p className="mt-2 flex items-center gap-2 text-xs text-slate-500">
                  <FileCheck2 className="h-3.5 w-3.5" />
                  Hashed on this device: <span className="font-medium">{fileName}</span>
                </p>
              )}
            </div>

            <div className="flex items-center gap-3 text-xs font-medium uppercase tracking-wide text-slate-400">
              <span className="h-px flex-1 bg-slate-200" />
              or paste the hash
              <span className="h-px flex-1 bg-slate-200" />
            </div>

            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (looksLikeHash) void verify(normalized);
              }}
            >
              <label className="label" htmlFor="verify-hash">
                SHA-256 hash
              </label>
              <textarea
                id="verify-hash"
                className="input font-mono text-xs"
                rows={2}
                placeholder="64 hexadecimal characters"
                value={hash}
                onChange={(e) => setHash(e.target.value)}
                spellCheck={false}
                autoComplete="off"
              />
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-slate-400">
                  {hash.trim() === ''
                    ? 'The hash printed on the signed copy or audit certificate.'
                    : looksLikeHash
                      ? 'Ready to check.'
                      : 'A SHA-256 hash has 64 characters (0-9, a-f).'}
                </p>
                <Button type="submit" loading={loading} disabled={busy || !looksLikeHash}>
                  <ShieldCheck className="h-4 w-4" />
                  Verify
                </Button>
              </div>
            </form>

            {error && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
                {error}
              </div>
            )}
          </CardContent>
        </Card>

        {result && !result.match && (
          <Card className="mt-6 border-amber-200">
            <CardContent className="flex items-start gap-4 py-5">
              <ShieldX className="mt-0.5 h-6 w-6 shrink-0 text-amber-500" />
              <div>
                <h2 className="text-base font-semibold">No match found</h2>
                <p className="mt-1 text-sm leading-relaxed text-slate-600">
                  This deployment did not seal a file with that SHA-256 hash. The file may have been
                  changed after it was signed or sealed, or it was produced somewhere else. Ask the
                  sender for the original file, or check that you hashed the signed copy rather than
                  another version.
                </p>
              </div>
            </CardContent>
          </Card>
        )}

        {result?.match && (
          <Card className="mt-6 border-emerald-200">
            <CardContent className="py-5">
              <div className="flex items-start gap-4">
                <CheckCircle2 className="mt-0.5 h-7 w-7 shrink-0 text-emerald-600" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-base font-semibold">Genuine sealed file</h2>
                    <Badge tone="green">{FILE_KIND_LABEL[result.fileKind]}</Badge>
                  </div>
                  <p className="mt-1 text-sm leading-relaxed text-slate-600">
                    The file you hashed is byte-for-byte the copy this deployment sealed. Changing
                    even one byte would produce a different hash and fail this check.
                  </p>

                  <dl className="mt-4 text-sm">
                    <div className="flex flex-col gap-1 py-3 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                      <dt className="shrink-0 text-slate-500">Document</dt>
                      <dd className="font-medium text-ink-900">{result.title}</dd>
                    </div>
                    <div className="flex flex-col gap-1 border-t border-slate-100 py-3 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                      <dt className="shrink-0 text-slate-500">Request status</dt>
                      <dd className="font-medium text-ink-900">
                        {result.status.replaceAll('_', ' ')}
                      </dd>
                    </div>
                    <HashRow
                      label="Completed"
                      value={
                        result.completedAt
                          ? new Date(result.completedAt).toLocaleString()
                          : 'Not completed'
                      }
                    />
                    <HashRow label="Signers" value={String(result.signerCount)} />
                    {result.documentSha256 && (
                      <HashRow label="Original document SHA-256" value={result.documentSha256} />
                    )}
                    <HashRow label="File SHA-256 (checked)" value={normalized} />
                  </dl>

                  <div
                    className={`mt-2 rounded-lg border px-4 py-3 text-sm ${
                      result.auditChain.ok
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-amber-200 bg-amber-50 text-amber-800'
                    }`}
                  >
                    <p className="flex items-center gap-2 font-medium">
                      {result.auditChain.ok ? (
                        <ShieldCheck className="h-4 w-4" />
                      ) : (
                        <ShieldAlert className="h-4 w-4" />
                      )}
                      {result.auditChain.ok
                        ? `Audit trail intact (${result.auditChain.chainedEvents} chained event${
                            result.auditChain.chainedEvents === 1 ? '' : 's'
                          })`
                        : 'Audit trail needs review'}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed">
                      {result.auditChain.ok
                        ? 'Every recorded event links to the one before it, so no event was changed, removed, or reordered after it was written.'
                        : 'The file itself matches what was sealed, but the audit events stored for this request no longer match their hash chain. Ask the sender to review the record.'}
                    </p>
                    {result.auditChain.ok && result.auditChain.headHash && (
                      <p className="mt-2 break-all font-mono text-[11px] opacity-80">
                        Chain head: {result.auditChain.headHash}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        <p className="mt-8 text-center text-xs leading-relaxed text-slate-400">
          Verification checks a sealed file from this Signara deployment only. It does not prove the
          identity of a signer or the legal effect of a document.
        </p>
      </main>
    </div>
  );
}

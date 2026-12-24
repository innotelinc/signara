import type { Metadata } from 'next';
import { VerifyClient } from './verify-client';

export const metadata: Metadata = {
  title: 'Verify a document',
  description:
    'Check whether a signed PDF or audit certificate was sealed by Signara and its audit trail is intact.',
};

export default function VerifyPage() {
  return <VerifyClient />;
}

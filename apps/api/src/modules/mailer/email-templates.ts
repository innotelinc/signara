import type {
  CompletionMailContext,
  SignerCodeMailContext,
  SigningMailContext,
} from './mailer.service';
import { Branding, PLATFORM_BRANDING } from '../branding/branding';

/** Escapes user-controlled text so template injection can't break HTML. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDeadline(date: Date | null | undefined): string {
  if (!date) return '';
  return date.toUTCString();
}

function shell(body: string, branding: Branding = PLATFORM_BRANDING): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(branding.displayName)}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#f5f7fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f5f7fa;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background-color:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb;">
            <tr>
              <td style="padding:28px 32px;background-color:${escapeHtml(branding.primaryColor)};">
                ${branding.logoUrl ? `<img src="${escapeHtml(branding.logoUrl)}" alt="" height="28" style="height:28px;vertical-align:middle;margin-right:10px;border:0;" />` : ''}<span style="color:#ffffff;font-size:20px;font-weight:700;letter-spacing:0.5px;">${escapeHtml(branding.displayName)}</span>
                ${branding.tagline ? `<span style="color:#cfe0ff;font-size:12px;margin-left:8px;">${escapeHtml(branding.tagline)}</span>` : ''}
              </td>
            </tr>
            <tr>
              <td style="padding:32px;color:#111827;font-size:15px;line-height:1.6;">
                ${body}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 32px 24px;border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px;line-height:1.5;">
                ${escapeHtml(branding.footerNote)}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function button(text: string, href: string, branding: Branding = PLATFORM_BRANDING): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;">
    <tr>
      <td style="border-radius:8px;background-color:${escapeHtml(branding.primaryColor)};">
        <a href="${escapeHtml(href)}" style="display:inline-block;padding:12px 28px;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;border-radius:8px;">${escapeHtml(text)}</a>
      </td>
    </tr>
  </table>`;
}

export function renderInviteEmail(
  ctx: SigningMailContext,
  branding: Branding = PLATFORM_BRANDING,
): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = `Please sign: ${ctx.documentTitle}`;
  const parts: string[] = [];
  parts.push(
    `<h2 style="margin:0 0 8px;color:#111827;font-size:18px;">You've been invited to sign</h2>`,
    `<p style="margin:0;">${ctx.signerName ? `<strong>${escapeHtml(ctx.signerName)}</strong>, you` : 'You'} have been asked to sign <strong>${escapeHtml(ctx.documentTitle)}</strong> via Signara.</p>`,
  );
  if (ctx.requestTitle && ctx.requestTitle !== ctx.documentTitle) {
    parts.push(
      `<p style="margin:8px 0 0;color:#374151;">Request: ${escapeHtml(ctx.requestTitle)}</p>`,
    );
  }
  if (ctx.deadline) {
    parts.push(
      `<p style="margin:8px 0 0;color:#374151;">Sign by: ${escapeHtml(formatDeadline(ctx.deadline))}</p>`,
    );
  }
  if (ctx.message) {
    parts.push(
      `<p style="margin:8px 0 0;color:#374151;font-style:italic;">"${escapeHtml(ctx.message)}"</p>`,
    );
  }
  if (ctx.accessCodeRequired) {
    parts.push(
      `<p style="margin:8px 0 0;color:#374151;">The sender requires an access code. Have the code they gave you ready to open the document.</p>`,
    );
  }
  if (ctx.emailCodeRequired) {
    parts.push(
      `<p style="margin:8px 0 0;color:#374151;">The sender requires an email check. When you open the link, we will email you a 6-digit code to confirm it is you.</p>`,
    );
  }
  parts.push(button('Review & sign document', ctx.signUrl, branding));
  parts.push(
    `<p style="margin:0;font-size:13px;color:#6b7280;">This link is personal and secret — don't forward it. If you're signing in sequence, others can't sign until your turn is complete.</p>`,
  );
  const html = shell(parts.join('\n'), branding);
  return {
    subject,
    html,
    text: `You've been invited to sign ${ctx.documentTitle}. Open ${ctx.signUrl}`,
  };
}

export function renderReminderEmail(
  ctx: SigningMailContext,
  branding: Branding = PLATFORM_BRANDING,
): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = `Reminder: ${ctx.documentTitle}`;
  const parts: string[] = [];
  parts.push(
    `<h2 style="margin:0 0 8px;color:#111827;font-size:18px;">Still waiting on your signature</h2>`,
    `<p style="margin:0;">This is a reminder to sign <strong>${escapeHtml(ctx.documentTitle)}</strong>.${ctx.deadline ? ` The requested deadline was ${escapeHtml(formatDeadline(ctx.deadline))}.` : ''}</p>`,
  );
  if (ctx.message) {
    parts.push(
      `<p style="margin:8px 0 0;color:#374151;font-style:italic;">"${escapeHtml(ctx.message)}"</p>`,
    );
  }
  parts.push(button('Sign the document', ctx.signUrl, branding));
  parts.push(
    `<p style="margin:0;font-size:13px;color:#6b7280;">If you've already signed, you can ignore this message.</p>`,
  );
  const html = shell(parts.join('\n'), branding);
  return { subject, html, text: `Reminder: please sign ${ctx.documentTitle}. Open ${ctx.signUrl}` };
}

/**
 * The completion mail — what the originator gets once every party has signed
 * (issue #83).
 *
 * The subject is the retired platform's, verbatim:
 * `Document <title> has been signed by all parties`. The body keeps its shape
 * too, with one deliberate departure, recorded in docs/OpenSignParity.md §2:
 * the old body said "Kindly download the document from the attachment", and
 * Signara does not attach the PDF (it lives in the object store and is fetched
 * through the web app), so the line links instead of promising an attachment.
 *
 * The From identity is the deployment's (`EmailService.from()`), never
 * per-tenant: changing it after the cutover is what would fail SPF/DKIM/DMARC,
 * and the whole point of #83 is that the completion mail must keep arriving.
 */
export function renderCompletionEmail(
  ctx: CompletionMailContext,
  branding: Branding = PLATFORM_BRANDING,
): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = `Document ${ctx.documentTitle} has been signed by all parties`;
  const greeting = ctx.senderName ? `Hi ${escapeHtml(ctx.senderName)},` : 'Hi,';
  const parts: string[] = [
    `<h2 style="margin:0 0 8px;color:#111827;font-size:18px;">All parties have signed</h2>`,
    `<p style="margin:0;">${greeting}</p>`,
    `<p style="margin:8px 0 0;">All parties have successfully signed the document <strong>${escapeHtml(ctx.documentTitle)}</strong>. Download the completed document from the link below.</p>`,
  ];
  parts.push(button('Download the signed document', ctx.documentUrl, branding));
  parts.push(
    `<p style="margin:0;font-size:13px;color:#6b7280;">The completed certificate and the full audit trail are available from the document page.</p>`,
  );
  const html = shell(parts.join('\n'), branding);
  return {
    subject,
    html,
    text: `${ctx.senderName ? `Hi ${ctx.senderName}, ` : ''}All parties have successfully signed the document ${ctx.documentTitle}. Download it: ${ctx.documentUrl}`,
  };
}

export function renderSignerCodeEmail(
  ctx: SignerCodeMailContext,
  branding: Branding = PLATFORM_BRANDING,
): {
  subject: string;
  html: string;
  text: string;
} {
  const subject = `Your verification code: ${ctx.documentTitle}`;
  const greeting = ctx.signerName ? `Hi ${escapeHtml(ctx.signerName)},` : 'Hi,';
  const parts: string[] = [
    `<h2 style="margin:0 0 8px;color:#111827;font-size:18px;">Your verification code</h2>`,
    `<p style="margin:0;">${greeting}</p>`,
    `<p style="margin:8px 0 0;">Enter this code to open and sign <strong>${escapeHtml(ctx.documentTitle)}</strong>:</p>`,
    `<p style="margin:20px 0;padding:14px 20px;display:inline-block;border:1px solid #d1d5db;border-radius:8px;background-color:#f9fafb;color:#111827;font-size:26px;font-weight:700;letter-spacing:6px;">${escapeHtml(ctx.code)}</p>`,
    `<p style="margin:0;color:#374151;">The code works once and expires in ${escapeHtml(ctx.expiresInMinutes)} minutes. If you did not open the signing link, you can ignore this email.</p>`,
  ];
  const html = shell(parts.join('\n'), branding);
  return {
    subject,
    html,
    text: `Your verification code for ${ctx.documentTitle} is ${ctx.code}. It expires in ${ctx.expiresInMinutes} minutes.`,
  };
}

export function renderNotificationEmail(
  title: string,
  body: string,
): { subject: string; html: string; text: string } {
  const parts: string[] = [
    `<h2 style="margin:0 0 8px;color:#111827;font-size:18px;">${escapeHtml(title)}</h2>`,
  ];
  if (body) {
    parts.push(
      `<p style="margin:0;color:#374151;">${escapeHtml(body).replace(/\n/g, '<br/>')}</p>`,
    );
  }
  const html = shell(parts.join('\n'));
  return { subject: title, html, text: body ? `${title}\n\n${body}` : title };
}

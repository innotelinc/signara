import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { BrandingService } from '../branding/branding.service';
import { Branding, PLATFORM_BRANDING } from '../branding/branding';
import {
  renderInviteEmail,
  renderReminderEmail,
  renderNotificationEmail,
  renderCompletionEmail,
  renderSignerCodeEmail,
} from './email-templates';

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  /** Optional plain-text fallback; when omitted a minimal text body is derived. */
  text?: string;
}

/**
 * What the originator sees once everyone has signed (issue #83). The recipient
 * is the request's sender, not a signer.
 */
export interface CompletionMailContext {
  senderName?: string | null;
  senderEmail: string;
  documentTitle: string;
  /** Where the originator downloads the signed PDF (the web document page). */
  documentUrl: string;
  /** Resolves the tenant's branding; absent means the platform identity. */
  organizationId?: string | null;
}

export interface SignerCodeMailContext {
  signerName?: string | null;
  signerEmail: string;
  documentTitle: string;
  code: string;
  expiresInMinutes: number;
  /** Resolves the tenant's branding; absent means the platform identity. */
  organizationId?: string | null;
}

export interface SigningMailContext {
  signerName?: string | null;
  signerEmail: string;
  documentTitle: string;
  requestTitle?: string | null;
  deadline?: Date | null;
  message?: string | null;
  signUrl: string;
  /** 'invite' | 'reminder' */
  kind: 'invite' | 'reminder';
  /** The sender asked for an access code the signer gets another way. */
  accessCodeRequired?: boolean;
  /** The sender asked for an emailed one-time code when the link opens. */
  emailCodeRequired?: boolean;
  /** Resolves the tenant's branding; absent means the platform identity. */
  organizationId?: string | null;
}

/**
 * Central SMTP delivery service.
 *
 * - Creates the nodemailer transporter lazily from SMTP_* configuration.
 * - `send()` returns `false` (and logs at debug level) when SMTP is not
 *   configured, so local development works without a mail server — workers
 *   treat that as "sent, nothing to do" rather than a failure to retry.
 * - Transport errors propagate to the caller so BullMQ can retry with
 *   backoff; the notification worker marks the row FAILED on throw.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: Transporter | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly branding: BrandingService,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.get<string>('smtp.host'));
  }

  from(): string {
    return this.config.get<string>('smtp.from') ?? 'Signara <no-reply@signara.innotel.us>';
  }

  /**
   * The envelope sender (SMTP MAIL FROM), when the deployment names one.
   *
   * Kept separate from {@link from} because they are different fields: the
   * header is what the signer sees, the envelope is what the relay authorises.
   * A relay that authenticates a mailbox refuses an envelope it did not
   * authenticate (Stalwart: `501 5.5.4 You are not allowed to send from this
   * address`), so a deployment whose product From is `no-reply@…` must still
   * envelope from the mailbox it logs in as.
   */
  envelopeFrom(): string | undefined {
    return this.config.get<string>('smtp.envelopeFrom')?.trim() || undefined;
  }

  /** Sends a signing invitation or reminder with the tenant's branding. */
  async sendSigningMail(ctx: SigningMailContext): Promise<boolean> {
    const { kind } = ctx;
    const branding = await this.resolveBranding(ctx.organizationId);
    const { html, text, subject } =
      kind === 'reminder' ? renderReminderEmail(ctx, branding) : renderInviteEmail(ctx, branding);
    return this.send({ to: ctx.signerEmail, subject, html, text });
  }

  /**
   * Sends the completion email to the request's originator (issue #83). The
   * `From` is the deployment's product identity (`from()`), not the tenant's and
   * not the alerts mailbox: the retired platform's wording is kept, but the
   * sender has to be the address this deployment is authorised to send as, which
   * is what keeps SPF/DKIM/DMARC aligned and the mail out of spam. See
   * {@link envelopeFrom} for the envelope half of that split.
   */
  async sendCompletionMail(ctx: CompletionMailContext): Promise<boolean> {
    const branding = await this.resolveBranding(ctx.organizationId);
    const { html, text, subject } = renderCompletionEmail(ctx, branding);
    return this.send({ to: ctx.senderEmail, subject, html, text });
  }

  /**
   * Sends a signer the one-time code that unlocks a signing session when the
   * sender asked for an email identity check. Sent to the signer's own address
   * under the tenant's branding; the code is never returned by the API.
   */
  async sendSignerCodeMail(ctx: SignerCodeMailContext): Promise<boolean> {
    const branding = await this.resolveBranding(ctx.organizationId);
    const { html, text, subject } = renderSignerCodeEmail(ctx, branding);
    return this.send({ to: ctx.signerEmail, subject, html, text });
  }

  /** Sends a generic notification email (in-app notification digests etc.). */
  async sendNotificationMail(input: {
    to: string;
    title: string;
    body?: string | null;
  }): Promise<boolean> {
    const { html, text, subject } = renderNotificationEmail(input.title, input.body ?? '');
    return this.send({ to: input.to, subject, html, text });
  }

  /**
   * Branding is a best-effort lookup: a missing tenant must not stop a signing
   * mail, so a failure here falls back to the platform identity rather than
   * throwing into the queue worker (issue #87).
   */
  private async resolveBranding(organizationId?: string | null): Promise<Branding> {
    try {
      return await this.branding.forOrganization(organizationId);
    } catch (err) {
      this.logger.warn(
        `could not resolve branding for ${organizationId ?? 'the platform'}: ${(err as Error).message}`,
      );
      return PLATFORM_BRANDING;
    }
  }

  async send(message: MailMessage): Promise<boolean> {
    if (!this.isConfigured()) {
      this.logger.debug(
        `SMTP not configured — skipping email to ${message.to} (subject: "${message.subject}")`,
      );
      return false;
    }

    const transporter = this.getTransporter();
    const envelopeFrom = this.envelopeFrom();
    await transporter.sendMail({
      from: this.from(),
      ...(envelopeFrom ? { envelope: { from: envelopeFrom } } : {}),
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text ?? this.stripHtml(message.html),
    });
    this.logger.log(`Email sent to ${message.to} (subject: "${message.subject}")`);
    return true;
  }

  // ------------------------------------------------------------- internals --
  private getTransporter(): Transporter {
    if (this.transporter) return this.transporter;

    const port = Number(this.config.get<number>('smtp.port') ?? 587);
    const user = this.config.get<string>('smtp.user') ?? '';
    const pass = this.config.get<string>('smtp.pass') ?? '';
    const secure = this.config.get<string>('smtp.secure') === 'true' || port === 465;
    // A relay reached by address while its certificate names a host fails
    // verification with "Hostname/IP does not match certificate's altnames",
    // which is every invitation, reminder and completion mail — the alert path
    // hid it, because Alertmanager has its own copy of this switch and kept
    // sending. Two answers, in order of preference:
    //   - SMTP_TLS_SERVERNAME names the certificate (SNI + the verified name) and
    //     leaves verification alone;
    //   - SMTP_TLS_INSECURE drops verification, which is a statement about one
    //     relay's certificate and off unless the deployment asks for it.
    const tlsServername = this.config.get<string>('smtp.tlsServername')?.trim() ?? '';
    const tlsInsecure = this.config.get<boolean>('smtp.tlsInsecure') === true;
    const tls: Record<string, unknown> = {};
    if (tlsServername) tls.servername = tlsServername;
    if (tlsInsecure) tls.rejectUnauthorized = false;

    this.transporter = nodemailer.createTransport({
      host: this.config.get<string>('smtp.host'),
      port,
      secure, // 465 = implicit TLS; else STARTTLS
      ...(Object.keys(tls).length > 0 ? { tls } : {}),
      ...(user && pass ? { auth: { user, pass } } : {}),
    });
    return this.transporter;
  }

  private stripHtml(html: string): string {
    return html
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ')
      .trim();
  }
}

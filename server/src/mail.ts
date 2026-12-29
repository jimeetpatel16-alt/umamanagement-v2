// Email goes through Resend (RESEND_API_KEY). SendGrid (SENDGRID_API_KEY) is
// still understood as a fallback. MAIL_FROM must be an address on a domain
// verified with the provider; with Resend and no MAIL_FROM, Resend's test
// sender is used, which only delivers to the Resend account's own email.
// Without any key - local development and tests - emails are written to
// .data/outbox.jsonl instead of being sent.
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export type Mail = { to: string; subject: string; text: string; html?: string; replyTo?: string };
export type Mailer = { enabled: boolean; provider: 'resend' | 'sendgrid' | 'none'; from: string; send: (m: Mail) => Promise<boolean>; sent: Mail[] };
export type MailConfig = { resendKey?: string; sendgridKey?: string; from?: string; fromName?: string; dataDir?: string };

const RESEND_TEST_SENDER = 'onboarding@resend.dev';
const looksLikeEmail = (s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);

export function makeMailer(cfg: MailConfig = {}): Mailer {
  const sent: Mail[] = [];
  const name = (cfg.fromName || 'The Big Box Group').replace(/[<>"]/g, '');
  const provider = cfg.resendKey ? 'resend' : cfg.sendgridKey && cfg.from ? 'sendgrid' : 'none';

  if (provider === 'none') {
    return {
      enabled: false, provider, from: '', sent,
      async send(m) {
        sent.push(m);
        if (cfg.dataDir) { await mkdir(cfg.dataDir, { recursive: true }); await appendFile(join(cfg.dataDir, 'outbox.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...m }) + '\n'); }
        return true;
      },
    };
  }

  if (provider === 'resend') {
    const from = cfg.from || RESEND_TEST_SENDER;
    return {
      enabled: true, provider, from, sent,
      async send(m) {
        if (!m.to || !looksLikeEmail(m.to)) return false;
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { authorization: `Bearer ${cfg.resendKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: `${name} <${from}>`, to: [m.to], subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}), ...(m.replyTo && looksLikeEmail(m.replyTo) ? { reply_to: m.replyTo } : {}) }),
          signal: AbortSignal.timeout(20_000),
        }).catch((e) => { console.warn('Resend unreachable', String(e)); return null; });
        if (!res || res.status >= 300) { console.warn('Resend send failed', res?.status, await res?.text().catch(() => '')); return false; }
        return true;
      },
    };
  }

  const from = cfg.from!;
  return {
    enabled: true, provider, from, sent,
    async send(m) {
      if (!m.to || !looksLikeEmail(m.to)) return false;
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.sendgridKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: m.to }] }],
          from: { email: from, name },
          ...(m.replyTo && looksLikeEmail(m.replyTo) ? { reply_to: { email: m.replyTo } } : {}),
          subject: m.subject,
          content: [{ type: 'text/plain', value: m.text }, ...(m.html ? [{ type: 'text/html', value: m.html }] : [])],
          tracking_settings: { click_tracking: { enable: false } },
        }),
        signal: AbortSignal.timeout(20_000),
      }).catch((e) => { console.warn('SendGrid unreachable', String(e)); return null; });
      if (!res || res.status >= 300) { console.warn('SendGrid send failed', res?.status, await res?.text().catch(() => '')); return false; }
      return true;
    },
  };
}

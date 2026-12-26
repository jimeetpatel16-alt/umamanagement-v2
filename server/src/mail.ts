// Email through SendGrid (SENDGRID_API_KEY + MAIL_FROM, a sender verified in
// SendGrid). Without a key — local development and tests — emails are written
// to .data/outbox.jsonl instead of being sent.
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export type Mail = { to: string; subject: string; text: string; html?: string };
export type Mailer = { enabled: boolean; send: (m: Mail) => Promise<boolean>; sent: Mail[] };

export function makeMailer(apiKey?: string, from?: string, fromName?: string, dataDir?: string): Mailer {
  const sent: Mail[] = [];
  if (!apiKey || !from) {
    return {
      enabled: false, sent,
      async send(m) {
        sent.push(m);
        if (dataDir) { await mkdir(dataDir, { recursive: true }); await appendFile(join(dataDir, 'outbox.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...m }) + '\n'); }
        return true;
      },
    };
  }
  return {
    enabled: true, sent,
    async send(m) {
      if (!m.to || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m.to)) return false;
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: m.to }] }],
          from: { email: from, name: fromName || 'UMA Management' },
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

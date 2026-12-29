// The look of every email the app sends: a navy header with the logo, a white
// card, a big code box or an orange button when there's something to do, and a
// short footer. Tables and inline styles only, so it shows the same in Gmail,
// Outlook and phone mail apps. Each email also has a plain-text version.
import type { AppEnv } from './env.js';

export type EmailParts = {
  /** Short line some mail apps show next to the subject. */
  preheader?: string;
  greeting?: string;
  heading: string;
  /** Paragraphs before the code, button or details. Plain text. */
  intro?: string[];
  /** A one-time code, shown large. */
  code?: string;
  codeNote?: string;
  /** Label + value pairs, e.g. the fields of a website enquiry. */
  rows?: [string, string][];
  button?: { label: string; url: string };
  /** Paragraphs after the code, button or details. */
  after?: string[];
  /** Small grey note at the bottom of the card (e.g. "didn't ask for this?"). */
  note?: string;
};

const NAVY = '#131f3c', ORANGE = '#df5d1c', INK = '#1a2235', MUTED = '#5b6478', LINE = '#e3e6ec', PAPER = '#f3f4f7';
const FONT = "'Poppins','Segoe UI',Helvetica,Arial,sans-serif";
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const paras = (list: string[] | undefined, style: string) => (list || []).filter(Boolean).map((p) => `<p style="${style}">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');

export async function businessName(env: AppEnv) {
  try { return String(((await env.store.get('settings', 'config'))?.data || {}).businessName || 'The Big Box Group'); } catch { return 'The Big Box Group'; }
}

/** Builds the HTML and plain-text versions of an email. `base` is the site's address, for the logo and links. */
export function renderEmail(p: EmailParts, opts: { base?: string; business?: string } = {}) {
  const business = opts.business || 'The Big Box Group';
  const base = (opts.base || '').replace(/\/+$/, '');
  const logo = base
    ? `<img src="${esc(base)}/brand/email-logo.png" width="200" height="59" alt="${esc(business)}" style="display:block;border:0;outline:none;width:200px;height:auto;">`
    : `<span style="font-family:${FONT};font-size:22px;font-weight:800;color:#ffffff;letter-spacing:.5px;">${esc(business.toUpperCase())}</span>`;
  const bodyP = `margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:24px;color:${INK};`;
  const code = p.code ? `
          <tr><td style="padding:4px 0 20px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td align="center" style="background:${PAPER};border:1px solid ${LINE};border-radius:10px;padding:22px 12px;">
              <div style="font-family:'Courier New',Courier,monospace;font-size:36px;line-height:40px;font-weight:700;letter-spacing:10px;color:${NAVY};">${esc(p.code)}</div>
              ${p.codeNote ? `<div style="margin-top:10px;font-family:${FONT};font-size:13px;color:${MUTED};">${esc(p.codeNote)}</div>` : ''}
            </td></tr></table>
          </td></tr>` : '';
  const rows = p.rows && p.rows.length ? `
          <tr><td style="padding:0 0 20px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border:1px solid ${LINE};border-radius:8px;">
              ${p.rows.filter((r) => r[1]).map(([k, v], i) => `<tr><td style="padding:10px 14px;${i ? `border-top:1px solid ${LINE};` : ''}font-family:${FONT};font-size:13px;color:${MUTED};width:38%;vertical-align:top;">${esc(k)}</td><td style="padding:10px 14px;${i ? `border-top:1px solid ${LINE};` : ''}font-family:${FONT};font-size:14px;color:${INK};vertical-align:top;">${esc(v).replace(/\n/g, '<br>')}</td></tr>`).join('')}
            </table>
          </td></tr>` : '';
  const button = p.button ? `
          <tr><td style="padding:4px 0 22px;">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-radius:6px;background:${ORANGE};">
              <a href="${esc(p.button.url)}" style="display:inline-block;padding:14px 26px;font-family:${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">${esc(p.button.label)}</a>
            </td></tr></table>
            <p style="margin:12px 0 0;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};">Button not working? Copy this link into your browser:<br><a href="${esc(p.button.url)}" style="color:${ORANGE};word-break:break-all;">${esc(p.button.url)}</a></p>
          </td></tr>` : '';
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(p.heading)}</title></head>
<body style="margin:0;padding:0;background:${PAPER};">
  ${p.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${PAPER};">${esc(p.preheader)}</div>` : ''}
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${PAPER};"><tr><td align="center" style="padding:28px 12px;">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:560px;">
      <tr><td style="background:${NAVY};border-radius:12px 12px 0 0;padding:22px 32px;">${logo}</td></tr>
      <tr><td style="height:4px;background:${ORANGE};font-size:0;line-height:0;">&nbsp;</td></tr>
      <tr><td style="background:#ffffff;border-radius:0 0 12px 12px;padding:32px 32px 26px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr><td>
            ${p.greeting ? `<p style="margin:0 0 6px;font-family:${FONT};font-size:15px;color:${MUTED};">${esc(p.greeting)}</p>` : ''}
            <h1 style="margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:700;color:${NAVY};">${esc(p.heading)}</h1>
            ${paras(p.intro, bodyP)}
          </td></tr>
          ${code}${rows}${button}
          ${p.after && p.after.length ? `<tr><td>${paras(p.after, bodyP)}</td></tr>` : ''}
          ${p.note ? `<tr><td style="padding-top:6px;border-top:1px solid ${LINE};"><p style="margin:14px 0 0;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED};">${esc(p.note)}</p></td></tr>` : ''}
        </table>
      </td></tr>
      <tr><td align="center" style="padding:20px 24px 6px;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};">
        ${esc(business)} · Labour hire &amp; recruitment<br>Unit 3/25 Loyalty Rd, North Rocks NSW 2151 · 0401 106 029
        ${base ? `<br><a href="${esc(base)}" style="color:${MUTED};">${esc(base.replace(/^https?:\/\//, ''))}</a>` : ''}
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
  const text = [
    p.greeting, p.heading, ...(p.intro || []),
    p.code ? `Your code is ${p.code}.${p.codeNote ? ' ' + p.codeNote : ''}` : '',
    ...(p.rows || []).filter((r) => r[1]).map(([k, v]) => `${k}: ${v}`),
    p.button ? `${p.button.label}: ${p.button.url}` : '',
    ...(p.after || []), p.note, `\n${business}`,
  ].filter(Boolean).join('\n\n');
  return { html, text };
}

/** Renders and sends one email. Returns false if it couldn't be sent. */
export async function sendEmail(env: AppEnv, to: string, subject: string, parts: EmailParts, extra: { replyTo?: string } = {}) {
  const business = await businessName(env);
  const { html, text } = renderEmail(parts, { base: env.config.publicUrl, business });
  return env.mail.send({ to, subject, text, html, ...(extra.replyTo ? { replyTo: extra.replyTo } : {}) });
}

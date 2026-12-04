// Outgoing email for password resets, through Resend (resend.com) when
// RESEND_API_KEY and MAIL_FROM are set in .env. Without them memsim runs in
// development mode and hands reset links to the browser instead; never run a
// public server that way.

export const mailConfigured = () => Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export async function sendResetEmail(to, link) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.MAIL_FROM,
      to: [to],
      subject: 'Reset your memsim password',
      text: `Someone asked to reset the password for your memsim account.\n\nChoose a new password: ${link}\n\nThe link works once and expires in 30 minutes. If this wasn't you, ignore this email; your password stays the same.`,
      html: `<p>Someone asked to reset the password for your memsim account.</p><p><a href="${escapeHtml(link)}">Choose a new password</a></p><p>The link works once and expires in 30 minutes. If this wasn't you, ignore this email; your password stays the same.</p>`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Resend returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

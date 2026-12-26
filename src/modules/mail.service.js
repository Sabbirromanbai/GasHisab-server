/**
 * Outbound mail via Resend (https://resend.com) — plain fetch, no SDK.
 * Configured only when BOTH RESEND_API_KEY and MAIL_FROM are set
 * (validated in src/config/auth.js createAuthConfig). Without them
 * `sendMail` throws MAIL_NOT_CONFIGURED so callers can answer honestly
 * instead of silently dropping a password-reset email.
 */
export const isMailConfigured = (mail) => Boolean(mail?.apiKey && mail?.from);

export const sendMail = async ({ mail, to, subject, html, text, fetchImpl = fetch }) => {
  if (!isMailConfigured(mail)) {
    const error = new Error('Email sending is not configured (RESEND_API_KEY + MAIL_FROM).');
    error.code = 'MAIL_NOT_CONFIGURED';
    throw error;
  }
  const response = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${mail.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: mail.from, to: [to], subject, html, text }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const error = new Error(`Resend rejected the email (${response.status}). ${detail.slice(0, 200)}`);
    error.code = 'MAIL_SEND_FAILED';
    throw error;
  }
  return response.json().catch(() => ({}));
};

/** Password-reset email (Bangla first — dealers read Bangla). */
export const sendPasswordResetMail = async ({ mail, to, name, url, fetchImpl }) => {
  const safeName = String(name ?? '').trim() || 'ব্যবহারকারী';
  return sendMail({
    mail,
    to,
    fetchImpl,
    subject: 'GasHisab — পাসওয়ার্ড রিসেট করুন (Reset your password)',
    text: [
      `আসসালামু আলাইকুম ${safeName},`,
      '',
      'আপনার GasHisab পাসওয়ার্ড রিসেট করতে এই লিংকে যান:',
      url,
      '',
      'লিংকটি ১ ঘণ্টা পর্যন্ত কাজ করবে। আপনি রিসেট না চাইলে এই ইমেইল উপেক্ষা করুন — আপনার পাসওয়ার্ড বদলাবে না।',
      '',
      '— GasHisab',
    ].join('\n'),
    html: `<div style="font-family:sans-serif;line-height:1.6;color:#111">
      <p>আসসালামু আলাইকুম ${safeName},</p>
      <p>আপনার GasHisab পাসওয়ার্ড রিসেট করতে নিচের বাটনে ক্লিক করুন:</p>
      <p><a href="${url}" style="display:inline-block;padding:12px 24px;border-radius:999px;background:#7c3aed;color:#fff;text-decoration:none;font-weight:bold">পাসওয়ার্ড রিসেট করুন</a></p>
      <p>লিংকটি ১ ঘণ্টা পর্যন্ত কাজ করবে। আপনি রিসেট না চাইলে এই ইমেইল উপেক্ষা করুন — আপনার পাসওয়ার্ড বদলাবে না।</p>
      <p>— GasHisab</p>
    </div>`,
  });
};

/** Email-verification mail for public sign-up (Bangla first). */
export const sendVerificationMail = async ({ mail, to, name, url, fetchImpl }) => {
  const safeName = String(name ?? '').trim() || 'ব্যবহারকারী';
  return sendMail({
    mail, to, fetchImpl,
    subject: 'GasHisab — ইমেইল যাচাই করুন (Verify your email)',
    text: [
      `আসসালামু আলাইকুম ${safeName},`, '',
      'আপনার GasHisab account যাচাই করতে এই লিংকে যান:', url, '',
      'আপনি account না খুললে এই ইমেইল উপেক্ষা করুন।', '', '— GasHisab',
    ].join('\n'),
    html: `<div style="font-family:sans-serif;line-height:1.6;color:#111"><p>আসসালামু আলাইকুম ${safeName},</p><p>আপনার GasHisab account যাচাই করতে <a href="${url}">এই লিংকে যান</a>।</p><p>আপনি account না খুললে এই ইমেইল উপেক্ষা করুন।</p><p>— GasHisab</p></div>`,
  });
};

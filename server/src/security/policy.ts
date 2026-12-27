// Password rules and simple rate limiting.

const COMMON = new Set([
  'password', 'password1', 'password123', '123456789', '1234567890', 'qwertyuiop', 'qwerty123', 'iloveyou', 'admin123', 'welcome1',
  'letmein123', 'abc123456', 'passw0rd', 'p@ssw0rd', 'football1', 'monkey123', 'dragon123', 'sunshine1', 'princess1', 'australia1',
  'sydney123', 'changeme', 'changeme1', 'trustno1', 'superman1', '11111111', '00000000', '12341234', 'aa123456', 'umamanagement',
]);

/** Returns a reason the password is too weak, or '' if it is fine. */
export function passwordProblem(password: string, personal: string[] = []) {
  const p = String(password || '');
  if (p.length < 10) return 'Use at least 10 characters.';
  if (p.length > 200) return 'That password is too long.';
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(p)).length;
  if (kinds < 3) return 'Use at least three of: lower-case letters, capitals, numbers, symbols.';
  const low = p.toLowerCase();
  if (COMMON.has(low) || /^(.)\1+$/.test(p)) return 'That password is too common. Choose something harder to guess.';
  for (const bit of personal) {
    const b = String(bit || '').toLowerCase().replace(/\s+/g, '');
    if (b.length >= 4 && low.replace(/\s+/g, '').includes(b)) return 'Don\'t use your name, mobile number or email in your password.';
  }
  return '';
}

/** Sliding-window limiter kept in memory (per server instance). */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  constructor(private limit: number, private windowMs: number) {}
  /** Records a hit; returns false when the key is over the limit. */
  take(key: string, now = Date.now()) {
    const list = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (list.length >= this.limit) { this.hits.set(key, list); return false; }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 50_000) this.prune(now);
    return true;
  }
  private prune(now: number) {
    for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
  }
}

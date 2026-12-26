// The photo reader, table reader and AI helper keep using Cloudflare Workers
// AI (it has a free daily allowance), called over its REST API from AWS.
// Set CF_ACCOUNT_ID and CF_AI_TOKEN (an API token with "Workers AI: Read").
export type AiRunner = { run: (model: string, input: unknown) => Promise<any> };

export function cloudflareAi(accountId?: string, token?: string): AiRunner | undefined {
  if (!accountId || !token) return undefined;
  return {
    async run(model: string, input: unknown) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(90_000),
      });
      const body: any = await res.json().catch(() => null);
      if (!res.ok || !body?.success) {
        const err = body?.errors?.[0];
        // Keep the provider's wording/codes (e.g. 4006 = daily allowance used up) so callers can react.
        throw new Error(`${err?.code || res.status} ${err?.message || 'Workers AI request failed'}`);
      }
      return body.result;
    },
  };
}

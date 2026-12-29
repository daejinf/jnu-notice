const MAX_AGE = 30 * 60_000;
const RETRY_INTERVAL = 10 * 60_000;
let nextAttempt = 0;

function isFresh(checkedAt: string | undefined, now: number) {
  const age = now - Date.parse(checkedAt ?? "");
  return age >= 0 && age < MAX_AGE;
}

// Only production can request a collection. Never take a repo or credentials from the client.
export async function requestNoticeRefresh(checkedAt?: string) {
  const now = Date.now();
  const repo = process.env.GITHUB_STORAGE_REPOSITORY ?? process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_STORAGE_TOKEN;
  if (process.env.VERCEL_ENV !== "production" || !repo || !token ||
      now < nextAttempt || isFresh(checkedAt, now)) return;

  // Coalesce concurrent visits on this instance. The workflow also checks after queuing.
  nextAttempt = now + RETRY_INTERVAL;
  const base = `https://api.github.com/repos/${repo}`;
  const headers = { Authorization: `Bearer ${token}`, "User-Agent": "jnu-notice-hub" };
  try {
    // A newer collection may be committed while Vercel is still deploying it.
    const latest = await fetch(`${base}/contents/data/notice-check-snapshot.json`, {
      headers: { ...headers, Accept: "application/vnd.github.raw+json" },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!latest.ok) throw new Error(`snapshot HTTP ${latest.status}`);
    if (isFresh((await latest.json()).checkedAt, now)) return;

    const result = await fetch(`${base}/dispatches`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ event_type: "notice-feed-stale" }),
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (!result.ok) throw new Error(`dispatch HTTP ${result.status}`);
  } catch (error) {
    console.warn("[notice-refresh] Could not request collection", error);
  }
}

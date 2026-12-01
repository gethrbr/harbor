/** A short GET to the local app's readiness probe. */
export async function localAppAnswers(origin: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${origin}/v1/health/ready`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

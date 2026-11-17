export async function readJson(request: Request, limit = 65_536): Promise<Record<string, unknown> | null> {
  if (!request.body || Number(request.headers.get("Content-Length")) > limit) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let count = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      count += chunk.value.byteLength;
      if (count > limit) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    const result = JSON.parse(body + decoder.decode());
    return result && typeof result === "object" && !Array.isArray(result) ? result : null;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

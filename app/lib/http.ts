/** JSON responses for route handlers. */

export const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

/**
 * A refusal, worded for the operator. `app/lib/request.ts` reads the `error`
 * key back out on the client, so the sentence written here is the sentence the
 * operator sees — the caller's fallback wording is only for a refusal that
 * names no reason at all.
 */
export const jsonError = (error: string, status: number) => jsonResponse({ error }, status);

export type JsonBody = { ok: true; body: unknown } | { ok: false; response: Response };

/**
 * Read a JSON request body without ever holding more than `maxBytes` of it.
 *
 * `request.json()` buffers whatever arrives before parsing, and the server
 * binds `0.0.0.0` with no auth, so an unbounded read is memory anyone who can
 * reach the port can make it spend. A declared `Content-Length` over the cap
 * is refused before reading; otherwise the stream is read and cancelled the
 * moment it passes the cap, which also covers a chunked body that declares
 * nothing. Over the cap is a 413; unreadable or unparseable is a 400. Shape
 * checks (object vs. array vs. null) stay with the caller's validator.
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBody> {
  const unreadable = { ok: false, response: jsonError("The request could not be read.", 400) } as const;
  const tooLarge = { ok: false, response: jsonError("The request is too large.", 413) } as const;

  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge;

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          return tooLarge;
        }
        chunks.push(value);
      }
    } catch {
      return unreadable;
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, body: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return unreadable;
  }
}

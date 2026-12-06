/** JSON response with no caching: every API answer depends on server state. */
export function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  const response = new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
  for (const [name, value] of new Headers(headers)) response.headers.append(name, value);
  return response;
}

/** Error answer with a stable machine-readable code; the client localizes the message. */
export function fail(status: number, code: string, extra: Record<string, unknown> = {}): Response {
  return json({ error: code, ...extra }, status);
}

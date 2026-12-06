// JSON API calls. Every POST is same-origin with a JSON body (the server checks Origin and type).

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: Record<string, unknown> | null,
  ) {
    super(code);
  }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(
    path,
    body === undefined
      ? { credentials: 'same-origin' }
      : {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
  );
  let data: Record<string, unknown> | null = null;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    // e.g. a platform error page instead of JSON
  }
  if (!response.ok || !data) {
    const code = typeof data?.['error'] === 'string' ? data['error'] : 'unavailable';
    throw new ApiError(response.status, code, data);
  }
  return data as T;
}

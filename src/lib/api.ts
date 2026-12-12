// Auth token is kept strictly in memory (never localStorage or sessionStorage).
let inMemoryAuthToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
    formData?: FormData;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {};
  if (inMemoryAuthToken) {
    headers.Authorization = `Bearer ${inMemoryAuthToken}`;
  }
  if (options.body !== undefined && !options.formData) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(path, {
    method: options.method ?? 'GET',
    headers,
    body: options.formData
      ? options.formData
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined,
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  let isJson = false;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
      isJson = true;
    } catch {
      parsed = { error: text };
    }
  } else {
    isJson = true;
  }

  if (!res.ok) {
    throw new ApiError(
      typeof parsed.error === 'string' && isJson ? parsed.error : `خطأ في الطلب (${res.status})`,
      res.status,
      typeof parsed.code === 'string' ? parsed.code : undefined
    );
  }

  if (!isJson) {
    throw new ApiError('استجابة غير صالحة من الخادم (تعذر الوصول إلى واجهة البرمجة /api)', 502);
  }

  return parsed as T;
}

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
    timeoutMs?: number;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {};
  if (inMemoryAuthToken) {
    headers.Authorization = `Bearer ${inMemoryAuthToken}`;
  }
  if (options.body !== undefined && !options.formData) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 58_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(path, {
      method: options.method ?? 'GET',
      headers,
      signal: controller.signal,
      body: options.formData
        ? options.formData
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ApiError('انتهت مهلة الاتصال بالخادم أثناء الرفع — يرجى المحاولة بملف أصغر أو إعادة المحاولة', 504);
    }
    throw new ApiError('تعذر الاتصال بالخادم — يرجى التحقق من الإنترنت أو حجم الملف والمحاولة مجددًا', 0);
  } finally {
    clearTimeout(timer);
  }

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
    if (res.status === 413) {
      throw new ApiError(
        'حجم الملف أكبر من الحد المسموح به على الاستضافة الحالية (الحد الأقصى على Vercel المجاني 4.5 ميجابايت). جرّبي ملفًا أصغر أو الإدخال النصي.',
        413
      );
    }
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

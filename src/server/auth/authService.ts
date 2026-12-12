import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { activeStore as mirqahStore } from '../store/store.js';
import type { UserProfile } from '../../shared/types.js';

export interface AuthenticatedRequest extends Request {
  verifiedUserId?: string;
  verifiedUser?: UserProfile;
}

// Ephemeral CSPRNG fallback when SESSION_SECRET is unset (never a hardcoded string)
const SIGNING_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`scrypt$${salt}$${derivedKey.toString('hex')}`);
    });
  });
}

export function verifyPassword(password: string, storedHash: string | null): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (!storedHash || !storedHash.startsWith('scrypt$')) {
      return resolve(false);
    }
    const [, salt, keyHex] = storedHash.split('$');
    if (!salt || !keyHex) return resolve(false);
    const expected = Buffer.from(keyHex, 'hex');
    crypto.scrypt(password, salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      if (derivedKey.length !== expected.length) return resolve(false);
      resolve(crypto.timingSafeEqual(derivedKey, expected));
    });
  });
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

export function signSessionToken(userId: string): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'MIRQAH' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = base64UrlEncode(
    JSON.stringify({
      sub: userId,
      iat: nowSec,
      exp: nowSec + TOKEN_TTL_SECONDS,
    })
  );
  const data = `${header}.${payload}`;
  const sig = base64UrlEncode(
    crypto.createHmac('sha256', SIGNING_SECRET).update(data).digest()
  );
  return `${data}.${sig}`;
}

export function verifySessionToken(token: string): { userId: string } | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, payload, sig] = parts;
    const data = `${header}.${payload}`;
    const expectedSig = base64UrlEncode(
      crypto.createHmac('sha256', SIGNING_SECRET).update(data).digest()
    );
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const decoded = JSON.parse(base64UrlDecode(payload)) as { sub?: string; exp?: number };
    if (!decoded.sub || !decoded.exp) return null;
    if (Math.floor(Date.now() / 1000) >= decoded.exp) return null;
    return { userId: decoded.sub };
  } catch {
    return null;
  }
}

/**
 * Authoritative Identity Guard:
 * Extracts and cryptographically verifies the Bearer token, binds `req.verifiedUserId`,
 * and NEVER trusts any `owner_id` or `user_id` supplied in request body or query params.
 */
export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      res.status(401).json({ error: 'يجب تسجيل الدخول للوصول إلى هذا المورد' });
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    const verified = verifySessionToken(token);
    if (!verified) {
      res.status(401).json({ error: 'جلسة غير صالحة أو منتهية الصلاحية، يرجى إعادة تسجيل الدخول' });
      return;
    }
    const user = await mirqahStore.findUserById(verified.userId);
    if (!user) {
      res.status(401).json({ error: 'الحساب غير موجود' });
      return;
    }
    req.verifiedUserId = user.id;
    req.verifiedUser = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      preferredLocale: user.preferredLocale,
      preferredTheme: user.preferredTheme,
      createdAt: user.createdAt,
    };
    next();
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'تعذر التحقق من الجلسة' });
  }
}

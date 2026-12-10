import { type NextRequest, NextResponse } from 'next/server';

/**
 * Edge-compatible session check for Next.js middleware.
 *
 * Uses zero @supabase/supabase-js SDK imports so it stays 100% compatible
 * with Vercel/Netlify Edge Runtime.
 *
 * Key guarantees:
 * - Only inspects actual Supabase session cookies (sb-<ref>-auth-token / .0, .1, ...)
 *   and NEVER treats PKCE code-verifier cookies (sb-<ref>-auth-token-code-verifier)
 *   as an active session.
 * - Decodes and validates the stored session payload (and verifies live token validity
 *   via Supabase REST /auth/v1/user before redirecting away from /login or /register)
 *   so stale or invalid cookies never trap users out of auth pages.
 */

const PUBLIC_ROUTES = [
  '/login',
  '/register',
  '/forgot-password',
  '/auth/callback',
];

const AUTH_COOKIE_REGEX = /^(sb-[a-z0-9_-]+-auth-token)(?:\.(\d+))?$/i;

interface ParsedSession {
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  cookieNames: string[];
}

function decodeBase64UrlToString(input: string): string {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function getJwtExp(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(decodeBase64UrlToString(parts[1]));
    return typeof payload?.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

function extractSessionFromCookies(request: NextRequest): {
  session: ParsedSession | null;
  authCookieNames: string[];
} {
  const cookies = request.cookies.getAll();
  const grouped = new Map<
    string,
    { single?: string; chunks: Array<{ index: number; value: string }>; names: string[] }
  >();

  for (const cookie of cookies) {
    if (cookie.name === 'supabase-auth-token') {
      const entry = grouped.get(cookie.name) ?? { chunks: [], names: [] };
      entry.single = cookie.value;
      entry.names.push(cookie.name);
      grouped.set(cookie.name, entry);
      continue;
    }

    const match = cookie.name.match(AUTH_COOKIE_REGEX);
    if (!match) continue;

    const baseName = match[1];
    const chunkIndex = match[2] !== undefined ? Number(match[2]) : null;
    const entry = grouped.get(baseName) ?? { chunks: [], names: [] };
    entry.names.push(cookie.name);

    if (chunkIndex === null) {
      entry.single = cookie.value;
    } else {
      entry.chunks.push({ index: chunkIndex, value: cookie.value });
    }
    grouped.set(baseName, entry);
  }

  const entries = Array.from(grouped.values());
  const allAuthCookieNames = entries.flatMap((g) => g.names);

  for (const entry of entries) {
    let rawValue = '';
    if (entry.single) {
      rawValue = entry.single;
    } else if (entry.chunks.length > 0) {
      entry.chunks.sort((a, b) => a.index - b.index);
      rawValue = entry.chunks.map((c) => c.value).join('');
    }

    if (!rawValue) continue;

    try {
      const jsonStr = rawValue.startsWith('base64-')
        ? decodeBase64UrlToString(rawValue.slice('base64-'.length))
        : rawValue;
      const parsed = JSON.parse(jsonStr);

      // Legacy format may be an array [access_token, refresh_token, ...]
      const accessToken = Array.isArray(parsed)
        ? typeof parsed[0] === 'string'
          ? parsed[0]
          : null
        : typeof parsed?.access_token === 'string'
          ? parsed.access_token
          : null;

      const refreshToken = Array.isArray(parsed)
        ? typeof parsed[1] === 'string'
          ? parsed[1]
          : null
        : typeof parsed?.refresh_token === 'string'
          ? parsed.refresh_token
          : null;

      if (accessToken || refreshToken) {
        const expiresAt =
          typeof parsed?.expires_at === 'number'
            ? parsed.expires_at
            : accessToken
              ? getJwtExp(accessToken)
              : null;

        return {
          session: {
            accessToken,
            refreshToken,
            expiresAt,
            cookieNames: entry.names,
          },
          authCookieNames: allAuthCookieNames,
        };
      }
    } catch {
      // Ignore malformed cookie and continue checking
    }
  }

  return { session: null, authCookieNames: allAuthCookieNames };
}

function clearAuthCookies(response: NextResponse, cookieNames: string[]) {
  for (const name of cookieNames) {
    response.cookies.set(name, '', { path: '/', maxAge: 0 });
  }
}

async function verifyAccessTokenWithSupabase(accessToken: string): Promise<'valid' | 'invalid' | 'unknown'> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  if (!supabaseUrl || !anonKey) return 'unknown';

  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${accessToken}`,
      },
      cache: 'no-store',
    });

    if (res.ok) return 'valid';
    if (res.status === 401 || res.status === 403) return 'invalid';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function updateSession(request: NextRequest) {
  const { pathname } = request.nextUrl;

  const isPublicRoute = PUBLIC_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`)
  );

  const { session, authCookieNames } = extractSessionFromCookies(request);

  // Redirect unauthenticated users away from protected routes
  if (!session && !isPublicRoute) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.searchParams.set('redirectedFrom', pathname);
    const response = NextResponse.redirect(url);
    if (authCookieNames.length > 0) {
      clearAuthCookies(response, authCookieNames);
    }
    return response;
  }

  // On auth pages (/login, /register, /forgot-password), only redirect to /dashboard
  // if the session token is actually valid (not expired or revoked).
  if (session && isPublicRoute && pathname !== '/auth/callback') {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const isAccessTokenFresh =
      !!session.accessToken &&
      (session.expiresAt === null || session.expiresAt > nowSeconds + 15);

    if (isAccessTokenFresh && session.accessToken) {
      const status = await verifyAccessTokenWithSupabase(session.accessToken);
      if (status === 'valid') {
        const url = request.nextUrl.clone();
        url.pathname = '/dashboard';
        url.search = '';
        return NextResponse.redirect(url);
      }
      if (status === 'invalid') {
        const response = NextResponse.next({ request });
        clearAuthCookies(response, authCookieNames);
        return response;
      }
    }
  }

  return NextResponse.next({ request });
}

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import type { EmailOtpType } from '@supabase/supabase-js';

/**
 * Auth Callback Route Handler
 *
 * Exchanges:
 * - Google OAuth PKCE authorization codes (`?code=...`)
 * - Email confirmation PKCE codes (`?code=...`)
 * - Email OTP / recovery links (`?token_hash=...&type=...`)
 *
 * Writes session cookies directly onto the redirect NextResponse so cookies
 * are reliably persisted across Next.js 13.5, Netlify, and Vercel runtimes.
 */
function getSafeNextPath(rawNext: string | null): string {
  if (!rawNext || !rawNext.startsWith('/') || rawNext.startsWith('//')) {
    return '/dashboard';
  }
  return rawNext;
}

function getRedirectBaseUrl(request: NextRequest, origin: string): string {
  const isLocalEnv = process.env.NODE_ENV === 'development';
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const forwardedProto =
    request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https';

  if (!isLocalEnv && forwardedHost) {
    return `${forwardedProto}://${forwardedHost}`;
  }
  return origin;
}

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);

  const code = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const type = searchParams.get('type') as EmailOtpType | null;
  const error = searchParams.get('error');
  const errorDescription = searchParams.get('error_description');

  const next = getSafeNextPath(searchParams.get('next'));
  const baseUrl = getRedirectBaseUrl(request, origin);

  if (error) {
    console.error('Auth callback error:', error, errorDescription);
    return NextResponse.redirect(
      `${baseUrl}/login?error=${encodeURIComponent(errorDescription ?? error)}`
    );
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  if (!supabaseUrl || !anonKey) {
    console.error('Missing Supabase environment variables in auth callback.');
    return NextResponse.redirect(`${baseUrl}/login?error=server_configuration_error`);
  }

  const cookiesToApply: Array<{
    name: string;
    value: string;
    options?: Record<string, unknown>;
  }> = [];

  const supabase = createServerClient(supabaseUrl, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach((cookie) => {
          cookiesToApply.push(cookie);
        });
      },
    },
  });

  const redirectWithCookies = (targetUrl: string) => {
    const response = NextResponse.redirect(targetUrl);
    for (const { name, value, options } of cookiesToApply) {
      response.cookies.set(name, value, options);
    }
    return response;
  };

  if (code) {
    const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);

    if (!exchangeError) {
      return redirectWithCookies(`${baseUrl}${next}`);
    }

    console.error('Code exchange failed:', exchangeError.message);
    const isMissingVerifier =
      exchangeError.message.toLowerCase().includes('code verifier') ||
      exchangeError.message.toLowerCase().includes('pkce');

    const errorMessage = isMissingVerifier
      ? 'Link opened in a different browser. If you confirmed your email, please sign in below.'
      : exchangeError.message;

    return redirectWithCookies(
      `${baseUrl}/login?error=${encodeURIComponent(errorMessage)}`
    );
  }

  if (tokenHash && type) {
    const { error: verifyError } = await supabase.auth.verifyOtp({
      type,
      token_hash: tokenHash,
    });

    if (!verifyError) {
      return redirectWithCookies(`${baseUrl}${next}`);
    }

    console.error('OTP verification failed:', verifyError.message);
    return redirectWithCookies(
      `${baseUrl}/login?error=${encodeURIComponent(verifyError.message)}`
    );
  }

  return NextResponse.redirect(
    `${baseUrl}/login?error=${encodeURIComponent('Authentication callback failed. Please try signing in again.')}`
  );
}

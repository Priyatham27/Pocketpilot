'use client';

import React, { useEffect } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAppStore } from '@/lib/store';

const PUBLIC_ROUTES = ['/login', '/register', '/forgot-password', '/auth/callback'];

function isPublicPath(pathname: string): boolean {
  return PUBLIC_ROUTES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`)
  );
}

/**
 * AuthGate — Client-side auth state listener.
 *
 * Responsibilities:
 * - Listen for Supabase auth state changes (sign in / sign out)
 * - Trigger fetchUserData() when a verified user session exists
 * - Clear stale local auth/store state and redirect to /login if a protected route
 *   is reached with an expired/revoked session
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const fetchUserData = useAppStore((state) => state.fetchUserData);
  const clearUserData = useAppStore((state) => state.clearUserData);

  useEffect(() => {
    const supabase = createClient();

    // Initial session check on mount
    supabase.auth
      .getUser()
      .then(async ({ data: { user }, error }) => {
        if (user && !error) {
          fetchUserData();
          return;
        }

        // Only clear local session & redirect if auth explicitly rejected the session
        // (avoid kicking user out on transient offline/network errors unless needed)
        const isNetworkError = error?.message?.toLowerCase().includes('fetch');
        if (!isNetworkError && !isPublicPath(window.location.pathname)) {
          await supabase.auth.signOut({ scope: 'local' });
          clearUserData();
          window.location.href = '/login';
        }
      })
      .catch((err) => {
        console.error('AuthGate getUser failed:', err);
      });

    // Listen for auth state changes (sign in, sign out, token refresh, etc.)
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'USER_UPDATED') {
        if (session?.user) {
          fetchUserData();
        }
      } else if (event === 'SIGNED_OUT') {
        clearUserData();
        if (!isPublicPath(window.location.pathname)) {
          window.location.href = '/login';
        }
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [fetchUserData, clearUserData]);

  // Render children immediately — middleware guards protected routes
  return <>{children}</>;
}

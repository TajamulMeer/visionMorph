/**
 * Admin Middleware — admin/middleware.ts
 *
 * Runs on every request via Next.js Edge Runtime.
 * Enforces admin-only access by verifying:
 *   1. Session cookie is present (set by NextAuth on sign-in)
 *   2. User email is in the ADMIN_EMAILS whitelist
 *   3. Firebase custom claim admin:true (checked server-side in API routes)
 *
 * Auth flow:
 *   /login → signs in with Google (NextAuth) → checks email whitelist
 *   → sets session cookie → middleware allows through
 *   → API routes verify Firebase admin claim for mutations
 *
 * Unauthenticated requests → redirect to /login
 * Non-admin authenticated → redirect to /unauthorized
 */

import { NextResponse, type NextRequest } from 'next/server';
import { getToken } from 'next-auth/jwt';

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────────────────────────

const PUBLIC_PATHS = new Set(['/login', '/unauthorized', '/api/auth']);

function isPublicPath(pathname: string): boolean {
  if (pathname === '/login' || pathname === '/unauthorized') return true;
  if (pathname.startsWith('/api/auth')) return true;
  return false;
}

function isAdminEmail(email: string): boolean {
  const allowedEmails = (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const allowedDomains = (process.env.ADMIN_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

  const lowerEmail = email.toLowerCase();

  if (allowedEmails.includes(lowerEmail)) return true;

  const domain = lowerEmail.split('@')[1];
  if (domain && allowedDomains.includes(domain)) return true;

  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// MIDDLEWARE
// ─────────────────────────────────────────────────────────────────────────────

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  // Always allow public paths
  if (isPublicPath(pathname)) {
    return NextResponse.next();
  }

  // Verify NextAuth JWT session
  let token: Awaited<ReturnType<typeof getToken>> | null = null;

  try {
    token = await getToken({
      req:    request,
      secret: process.env.NEXTAUTH_SECRET,
    });
  } catch {
    // Token verification failed
  }

  // Not authenticated → redirect to login
  if (!token || !token.email) {
    const loginUrl = new URL('/login', request.url);
    loginUrl.searchParams.set('callbackUrl', pathname);
    return NextResponse.redirect(loginUrl);
  }

  // Authenticated but not admin email → unauthorized
  if (!isAdminEmail(token.email)) {
    const unauthorizedUrl = new URL('/unauthorized', request.url);
    return NextResponse.redirect(unauthorizedUrl);
  }

  // Inject admin email as header for API routes
  const response = NextResponse.next();
  response.headers.set('x-admin-email', token.email);
  response.headers.set('x-admin-uid',   token.sub ?? '');

  return response;
}

export const config = {
  matcher: [
    // Match all routes except static files and Next.js internals
    '/((?!_next/static|_next/image|favicon.ico|logo.png).*)',
  ],
};

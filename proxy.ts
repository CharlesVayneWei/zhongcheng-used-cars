import { NextResponse, type NextRequest } from 'next/server';
import { ADMIN_ACTIVE_SESSION_COOKIE, ADMIN_SESSION_COOKIE, isProtectedAdminPath } from '@/lib/auth/constants';

export function proxy(request: NextRequest) {
  if (isProtectedAdminPath(request.nextUrl.pathname) &&
      (!request.cookies.get(ADMIN_SESSION_COOKIE)?.value || !request.cookies.get(ADMIN_ACTIVE_SESSION_COOKIE)?.value)) {
    const url = request.nextUrl.clone();
    url.pathname = '/admin/login';
    url.search = '';
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = { matcher: ['/admin/:path*'] };

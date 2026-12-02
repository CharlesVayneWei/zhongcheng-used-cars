export const ADMIN_SESSION_COOKIE = 'zc_admin_session';
export const ADMIN_ACTIVE_SESSION_COOKIE = 'zc_admin_active_session';

const PUBLIC_ADMIN_PATHS = new Set(['/admin/login', '/admin/forgot-password']);

export function isProtectedAdminPath(pathname: string) {
  return (pathname === '/admin' || pathname.startsWith('/admin/')) && !PUBLIC_ADMIN_PATHS.has(pathname);
}

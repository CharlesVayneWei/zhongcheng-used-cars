'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ADMIN_ACTIVE_SESSION_COOKIE, isProtectedAdminPath } from '@/lib/auth/constants';

export function AdminSessionGuard({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    function hasActiveSession() {
      return document.cookie.split(';').some((cookie) => cookie.trim() === `${ADMIN_ACTIVE_SESSION_COOKIE}=${sessionId}`);
    }

    function concealAdmin() {
      if (content.current) content.current.hidden = true;
    }

    function endSession() {
      concealAdmin();
      if (!hasActiveSession()) return;

      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${ADMIN_ACTIVE_SESSION_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax${secure}`;
      void fetch('/api/admin/session/end', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sessionId),
        keepalive: true,
      }).catch(() => {
        // The missing marker already blocks this browser from using the old session.
      });
    }

    function checkSession() {
      if (hasActiveSession()) return;
      concealAdmin();
      if (document.visibilityState === 'visible' && isProtectedAdminPath(window.location.pathname)) {
        window.location.replace('/admin/login');
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === 'hidden') endSession();
      else checkSession();
    }

    function onHistoryChange() {
      if (isProtectedAdminPath(window.location.pathname)) checkSession();
      else endSession();
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', endSession);
    window.addEventListener('pageshow', checkSession);
    window.addEventListener('popstate', onHistoryChange, true);
    onVisibilityChange();
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', endSession);
      window.removeEventListener('pageshow', checkSession);
      window.removeEventListener('popstate', onHistoryChange, true);
    };
  }, [sessionId]);

  return <div ref={content}>{children}</div>;
}

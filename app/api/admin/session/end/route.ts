import { revokeHiddenAdminSession } from '@/lib/auth/session';
import { validUuid } from '@/lib/validation/id';

export async function POST(request: Request) {
  if (request.headers.get('sec-fetch-site') !== 'same-origin') return new Response(null, { status: 403 });

  const sessionId: unknown = await request.json().catch(() => null);
  if (typeof sessionId !== 'string' || !validUuid(sessionId)) return new Response(null, { status: 400 });

  await revokeHiddenAdminSession(sessionId);
  return new Response(null, { status: 204 });
}

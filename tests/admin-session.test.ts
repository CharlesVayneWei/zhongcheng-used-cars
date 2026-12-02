import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cookies } from 'next/headers';
import { POST } from '@/app/api/admin/session/end/route';
import { ADMIN_ACTIVE_SESSION_COOKIE, ADMIN_SESSION_COOKIE } from '@/lib/auth/constants';
import { getCurrentAdmin } from '@/lib/auth/session';
import { query } from '@/lib/db/pool';
import { hashToken } from '@/lib/security/tokens';

vi.mock('next/headers', () => ({ cookies: vi.fn() }));
vi.mock('@/lib/db/pool', () => ({ query: vi.fn() }));

const sessionId = '01234567-89ab-4def-89ab-0123456789ab';
const previousId = '01234567-89ab-4def-89ab-0123456789ac';
const token = 'a'.repeat(43);
const cookieValues = new Map<string, string>();
const setCookie = vi.fn();

function endRequest(id: string, site: string) {
  return new Request('https://example.test/api/admin/session/end', {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': site, 'Content-Type': 'application/json' },
    body: JSON.stringify(id),
  });
}

describe('后台页面会话', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('DATABASE_URL', 'postgresql://localhost/unused_test');
    cookieValues.clear();
    cookieValues.set(ADMIN_SESSION_COOKIE, token);
    vi.mocked(cookies).mockResolvedValue({
      get: (name: string) => cookieValues.has(name) ? { name, value: cookieValues.get(name) } : undefined,
      set: setCookie,
    } as unknown as Awaited<ReturnType<typeof cookies>>);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('活动标记已清除时，旧 Cookie 无法访问后台，即使注销请求尚未到达', async () => {
    await expect(getCurrentAdmin()).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  it('服务端用活动标记和 HttpOnly 凭据共同验证同一条会话', async () => {
    cookieValues.set(ADMIN_ACTIVE_SESSION_COOKIE, sessionId);
    vi.mocked(query).mockResolvedValue({ rows: [], command: 'SELECT', rowCount: 0, oid: 0, fields: [] });

    await expect(getCurrentAdmin()).resolves.toBeNull();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('s.token_hash = $1 and s.id = $2'), [hashToken(token), sessionId]);
  });

  it('旧页面迟到的注销请求只能撤销原会话，也不会修改新登录的 Cookie', async () => {
    cookieValues.set(ADMIN_ACTIVE_SESSION_COOKIE, sessionId);
    const response = await POST(endRequest(previousId, 'same-origin'));

    expect(response.status).toBe(204);
    expect(query).toHaveBeenCalledWith('delete from admin_sessions where token_hash = $1 and id = $2', [hashToken(token), previousId]);
    expect(setCookie).not.toHaveBeenCalled();
  });

  it('跨站请求和无效的会话编号无法触发注销', async () => {
    expect((await POST(endRequest(sessionId, 'cross-site'))).status).toBe(403);
    expect((await POST(endRequest('invalid', 'same-origin'))).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });
});

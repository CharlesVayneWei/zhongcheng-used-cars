import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { deleteCarAction, saveCarAction } from '@/lib/actions/cars';
import { requireAdmin } from '@/lib/data/admin';
import { cleanExpiredCarImages, expireArchivedCars } from '@/lib/data/archived-cars';
import { getLatestArrivals, getPublicCar, searchPublicCars } from '@/lib/data/cars';
import { query, withTransaction } from '@/lib/db/pool';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/config', () => ({ hasDatabaseConfig: () => true, isDemoMode: false }));
vi.mock('@/lib/data/admin', () => ({ requireAdmin: vi.fn() }));
vi.mock('@/lib/db/pool', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

const databaseUrl = process.env.TEST_DATABASE_URL;

function testDatabaseSafetyError(
  value: string | undefined,
  productionUrl = process.env.DATABASE_URL,
  nodeEnv = process.env.NODE_ENV,
) {
  if (!value) return null;
  if (nodeEnv === 'production') return '生产 NODE_ENV 下禁止运行数据库集成测试';
  if (productionUrl && value === productionUrl) return 'TEST_DATABASE_URL 不得与 DATABASE_URL 相同';
  try {
    const parsed = new URL(value);
    const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) return 'TEST_DATABASE_URL 协议无效';
    if (!/(?:^|[_-])(test|testing|ci)(?:$|[_-])/i.test(databaseName)) {
      return '测试数据库名称必须明确包含 test、testing 或 ci 标识';
    }
  } catch {
    return 'TEST_DATABASE_URL 不是有效的 PostgreSQL URL';
  }
  return null;
}

describe('PostgreSQL 集成测试连接保护', () => {
  const safeUrl = 'postgresql://tester:example@127.0.0.1:5432/zhongcheng_test';

  it('接受独立且明确命名的测试库', () => {
    expect(testDatabaseSafetyError(safeUrl, undefined, 'test')).toBeNull();
  });

  it('拒绝生产库名称、与生产连接相同或生产 NODE_ENV', () => {
    expect(testDatabaseSafetyError('postgresql://tester:example@127.0.0.1:5432/zhongcheng_db', undefined, 'test')).toContain('必须明确包含');
    expect(testDatabaseSafetyError(safeUrl, safeUrl, 'test')).toContain('不得与 DATABASE_URL 相同');
    expect(testDatabaseSafetyError(safeUrl, undefined, 'production')).toContain('生产 NODE_ENV');
  });
});

describe.skipIf(!databaseUrl)('PostgreSQL 16 集成', () => {
  it('车辆下架后隐藏，保留三个月后删除，重新上架取消到期清理', async () => {
    const safetyError = testDatabaseSafetyError(databaseUrl);
    if (safetyError) throw new Error(`拒绝连接不安全的测试数据库：${safetyError}`);
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const client = await pool.connect();
    const schema = `zc_test_${randomUUID().replaceAll('-', '')}`;
    const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zc-archive-'));
    vi.stubEnv('UPLOAD_DIR', uploadDir);
    try {
      await client.query(`create schema "${schema}"`);
      await client.query(`set search_path to "${schema}", public`);
      await client.query(await fs.readFile('database/migrations/001_initial.sql', 'utf8'));
      const adminId = (await client.query<{ id: string }>(
        `insert into admins(login_name,display_name,password_hash) values ('tester','测试管理员',$1) returning id`,
        ['$2b$12$1VZr0gGsKbXw3dFqM8xCBew7IOAFy2MOzRkB1wiCOi3I6G9s8oT1q'],
      )).rows[0].id;
      vi.mocked(requireAdmin).mockResolvedValue({
        admin: { id: adminId, login_name: 'tester', display_name: '测试管理员', session_id: randomUUID() },
      });
      vi.mocked(query).mockImplementation((sql, values) => client.query(sql, values));
      vi.mocked(withTransaction).mockImplementation(async (work) => {
        await client.query('begin');
        try {
          const result = await work(client);
          await client.query('commit');
          return result;
        } catch (error) {
          await client.query('rollback');
          throw error;
        }
      });

      const carId = (await client.query<{ id: string }>(
        "insert into cars(title, status) values ('测试车', 'draft') returning id",
      )).rows[0].id;
      const legacyId = (await client.query<{ id: string }>(
        "insert into cars(title, status, updated_at) values ('旧下架车', 'archived', now() - interval '1 year') returning id",
      )).rows[0].id;
      const imageId = randomUUID();
      const storagePath = `${carId}/${imageId}.webp`;
      const diskPath = path.join(uploadDir, carId, `${imageId}.webp`);
      await fs.mkdir(path.dirname(diskPath));
      await fs.writeFile(diskPath, 'test image fixture');
      await client.query(
        `insert into car_images(id,car_id,storage_path,sort_order,is_cover,mime_type,size_bytes)
         values ($1,$2,$3,0,true,'image/webp',18)`,
        [imageId, carId, storagePath],
      );

      const save = async (status: string) => {
        const form = new FormData();
        const fields = {
          id: carId, title: '测试车', brand: '宝马', model: '530Li', registration_year: '2022',
          registration_province: '浙江', registration_city: '杭州', mileage_km: '10000',
          cash_price_yuan: '300000', condition_description: '车况良好', status,
          insurance_status: 'insured', insurance_expiry: '2027-01-01',
        };
        for (const [name, value] of Object.entries(fields)) form.set(name, value);
        expect(await saveCarAction({ ok: false, message: '' }, form)).toMatchObject({ ok: true });
      };
      const latestAudit = async () => (await client.query<{ id: number; deadline: Date; expected: Date }>(
        `select id, (details->>'archiveExpiresAt')::timestamptz as deadline,
           ((created_at at time zone 'Asia/Shanghai') + interval '3 months') at time zone 'Asia/Shanghai' as expected
         from admin_audit_logs where entity_id = $1 and action = 'car.update' order by id desc limit 1`,
        [carId],
      )).rows[0];
      const makeDue = async () => {
        await client.query(
          `update admin_audit_logs
           set details = details || jsonb_build_object('archiveExpiresAt', now())
           where id = $1`, [(await latestAudit()).id],
        );
      };

      await save('published');
      expect(await getPublicCar(carId)).toMatchObject({ id: carId, insurance_expiry: '2027-01-01' });
      await save('archived');
      const firstArchive = await latestAudit();
      expect(Math.abs(firstArchive.deadline.getTime() - firstArchive.expected.getTime())).toBeLessThan(1000);
      expect(await getPublicCar(carId)).toBeNull();
      expect((await searchPublicCars()).count).toBe(0);
      expect(await expireArchivedCars()).toBe(0);
      await expect(fs.access(diskPath)).resolves.toBeUndefined();
      await save('archived');
      expect((await latestAudit()).deadline).toEqual(firstArchive.deadline);

      await makeDue();
      await save('published');
      expect(await expireArchivedCars()).toBe(0);
      expect(await getPublicCar(carId)).toMatchObject({ id: carId });
      await save('archived');
      expect(await expireArchivedCars()).toBe(0);
      await makeDue();
      expect(await expireArchivedCars()).toBe(1);
      expect(await expireArchivedCars()).toBe(0);
      expect((await client.query('select id from cars')).rows).toEqual([{ id: legacyId }]);
      expect((await client.query('select id from car_images where car_id = $1', [carId])).rowCount).toBe(0);
      expect((await client.query('select storage_path from storage_cleanup_queue')).rows).toEqual([{ storage_path: storagePath }]);
      await cleanExpiredCarImages();
      await expect(fs.access(diskPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await client.query('select storage_path from storage_cleanup_queue')).rowCount).toBe(0);
      expect((await client.query("select action from admin_audit_logs where entity_id = $1 and action = 'car.archive.expire'", [carId])).rowCount).toBe(1);

      const deleteForm = new FormData();
      deleteForm.set('carId', legacyId);
      await expect(deleteCarAction(deleteForm)).rejects.toThrow('NEXT_REDIRECT');
      expect((await client.query('select id from cars')).rowCount).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      vi.resetAllMocks();
      await client.query(`drop schema if exists "${schema}" cascade`);
      client.release();
      await pool.end();
      await fs.rm(uploadDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('覆盖认证状态、车辆 CRUD、公开边界、图片删除和数据约束', async () => {
    const safetyError = testDatabaseSafetyError(databaseUrl);
    if (safetyError) throw new Error(`拒绝连接不安全的测试数据库：${safetyError}`);
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const client = await pool.connect();
    const schema = `zc_test_${randomUUID().replaceAll('-', '')}`;
    try {
      await client.query(`create schema "${schema}"`);
      await client.query(`set search_path to "${schema}", public`);
      const migration = await fs.readFile(path.join(process.cwd(), 'database/migrations/001_initial.sql'), 'utf8');
      await client.query(migration);

      const admin = await client.query<{ id: string }>(
        `insert into admins(login_name,display_name,password_hash) values ('tester','测试管理员',$1) returning id`,
        ['$2b$12$1VZr0gGsKbXw3dFqM8xCBew7IOAFy2MOzRkB1wiCOi3I6G9s8oT1q'],
      );
      const adminId = admin.rows[0].id;
      const rawToken = 'session-token-that-never-enters-the-database';
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      await client.query(
        `insert into admin_sessions(admin_id,token_hash,expires_at) values ($1,$2,now()+interval '1 hour')`,
        [adminId, tokenHash],
      );
      const stored = await client.query('select token_hash from admin_sessions');
      expect(stored.rows[0].token_hash).toBe(tokenHash);
      expect(stored.rows[0].token_hash).not.toContain(rawToken);

      const allowed = [];
      for (let index = 0; index < 6; index += 1) {
        const result = await client.query<{ value: boolean }>(
          `select consume_auth_attempt('login',$1,5,interval '15 minutes') as value`,
          ['a'.repeat(64)],
        );
        allowed.push(result.rows[0].value);
      }
      expect(allowed).toEqual([true, true, true, true, true, false]);

      const car = await client.query<{ id: string }>(
        `insert into cars(title,status,created_by,updated_by) values ('草稿车','draft',$1,$1) returning id`,
        [adminId],
      );
      const carId = car.rows[0].id;
      await expect(client.query(
        `update cars set title='测试车',brand='宝马',model='530Li',registration_year=2022,
         registration_province='浙江',registration_city='杭州',mileage_km=10000,cash_price_yuan=300000,
         condition_description='车况良好',status='published' where id=$1`,
        [carId],
      )).rejects.toThrow();

      const imageId = randomUUID();
      await client.query(
        `insert into car_images(id,car_id,storage_path,sort_order,is_cover,mime_type,size_bytes,created_by)
         values ($1,$2,$3,0,true,'image/webp',100,$4)`,
        [imageId, carId, `${carId}/${imageId}.webp`, adminId],
      );
      await client.query(
        `update cars set title='测试车',brand='宝马',model='530Li',registration_year=2022,
         registration_province='浙江',registration_city='杭州',mileage_km=10000,cash_price_yuan=300000,
         condition_description='车况良好',status='published',published_at=now() where id=$1`,
        [carId],
      );
      await client.query(`insert into cars(title,status,created_by,updated_by) values ('隐藏草稿','draft',$1,$1)`, [adminId]);
      const publicRows = await client.query(`select title from cars where status in ('published','sold')`);
      expect(publicRows.rows.map((row) => row.title)).toEqual(['测试车']);
      await expect(client.query('delete from car_images where id=$1', [imageId])).rejects.toThrow();

      await client.query(`update cars set cash_price_yuan=288000 where id=$1`, [carId]);
      expect((await client.query('select cash_price_yuan from cars where id=$1', [carId])).rows[0].cash_price_yuan).toBe('288000');
      await client.query(`update cars set status='archived' where id=$1`, [carId]);
      await client.query('delete from cars where id=$1', [carId]);
      expect((await client.query('select count(*)::integer as value from car_images where car_id=$1', [carId])).rows[0].value).toBe(0);
    } finally {
      await client.query(`drop schema if exists "${schema}" cascade`);
      client.release();
      await pool.end();
    }
  }, 30_000);

  it('首页按首次发布时间保留三辆在售车，跨周沿用并随发布和状态更新', async () => {
    const safetyError = testDatabaseSafetyError(databaseUrl);
    if (safetyError) throw new Error(`拒绝连接不安全的测试数据库：${safetyError}`);
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const client = await pool.connect();
    const schema = `zc_test_${randomUUID().replaceAll('-', '')}`;
    try {
      await client.query(`create schema "${schema}"`);
      await client.query(`set search_path to "${schema}", public`);
      await client.query(await fs.readFile('database/migrations/001_initial.sql', 'utf8'));
      const adminId = (await client.query<{ id: string }>(
        `insert into admins(login_name,display_name,password_hash) values ('tester','测试管理员',$1) returning id`,
        ['$2b$12$1VZr0gGsKbXw3dFqM8xCBew7IOAFy2MOzRkB1wiCOi3I6G9s8oT1q'],
      )).rows[0].id;
      vi.mocked(requireAdmin).mockResolvedValue({
        admin: { id: adminId, login_name: 'tester', display_name: '测试管理员', session_id: randomUUID() },
      });
      vi.mocked(query).mockImplementation((sql, values) => client.query(sql, values));
      vi.mocked(withTransaction).mockImplementation(async (work) => {
        await client.query('begin');
        try {
          const result = await work(client);
          await client.query('commit');
          return result;
        } catch (error) {
          await client.query('rollback');
          throw error;
        }
      });

      const fields = {
        brand: '宝马', model: '530Li', registration_year: '2022', registration_province: '浙江',
        registration_city: '杭州', mileage_km: '10000', cash_price_yuan: '300000', condition_description: '车况良好',
      };
      const seed = async (title: string, publishedAt: string | null) => {
        const carId = (await client.query<{ id: string }>('insert into cars(title) values ($1) returning id', [title])).rows[0].id;
        await client.query(
          `insert into car_images(car_id,storage_path,sort_order,mime_type,size_bytes) values ($1,$2,0,'image/webp',100)`,
          [carId, `${carId}/${randomUUID()}.webp`],
        );
        await client.query(
          `update cars set brand=$2,model=$3,registration_year=$4,registration_province=$5,registration_city=$6,
           mileage_km=$7,cash_price_yuan=$8,condition_description=$9,
           published_at=$10,status=case when $10::timestamptz is null then 'draft'::car_status else 'published'::car_status end
           where id=$1`,
          [carId, ...Object.values(fields), publishedAt],
        );
        return carId;
      };
      const save = async (id: string, title: string, status: string) => {
        const form = new FormData();
        for (const [name, value] of Object.entries({ ...fields, id, title, status })) form.set(name, value);
        expect(await saveCarAction({ ok: false, message: '' }, form)).toMatchObject({ ok: true });
      };
      const titles = async (time: string) => (await getLatestArrivals(3, new Date(time)))
        .map(({ car }) => car.title);

      const sunday = await seed('周日发布', '2026-11-29T15:59:59Z');
      const legacy = await seed('历史重新上架', '2026-11-29T15:59:58Z');
      await client.query(
        `insert into admin_audit_logs(user_id,action,entity_type,entity_id,details,created_at)
         values ($1,'car.update','car',$2,'{"status":"published"}','2026-11-26T10:00:00Z')`,
        [adminId, legacy],
      );
      const imported = await seed('历史导入', '2026-11-28T10:00:00Z');
      await seed('更早发布', '2026-11-25T10:00:00Z');
      const monday = await seed('周一发布', '2026-11-30T05:00:00Z');
      const draft = await seed('未发布草稿', null);

      const beforeMonday = ['周日发布', '历史导入', '历史重新上架'];
      expect(await titles('2026-11-29T15:59:59Z')).toEqual(beforeMonday);
      expect(await titles('2026-11-29T16:00:00Z')).toEqual(beforeMonday);
      expect(await titles('2026-11-30T05:00:00Z')).toEqual(['周一发布', '周日发布', '历史导入']);

      vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
      await save(monday, '周一发布', 'sold');
      await save(sunday, '周日发布', 'archived');
      await save(imported, '历史导入', 'archived');
      expect(await titles('2026-12-08T00:00:00Z')).toEqual(['历史重新上架', '更早发布']);
      await save(imported, '历史导入', 'published');
      const arrivals = await getLatestArrivals(3, new Date('2026-12-08T00:00:00Z'));
      expect(arrivals.map(({ car, firstPublishedAt }) => [car.title, firstPublishedAt])).toEqual([
        ['历史导入', '2026-11-28T10:00:00.000Z'],
        ['历史重新上架', '2026-11-26T10:00:00.000Z'],
        ['更早发布', '2026-11-25T10:00:00.000Z'],
      ]);
      await save(draft, '草稿首次发布', 'published');
      expect(await titles('2026-12-08T00:00:00Z')).toEqual(['草稿首次发布', '历史导入', '历史重新上架']);
    } finally {
      vi.useRealTimers();
      vi.resetAllMocks();
      await client.query(`drop schema if exists "${schema}" cascade`);
      client.release();
      await pool.end();
    }
  }, 30_000);
});

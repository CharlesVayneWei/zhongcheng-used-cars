import 'server-only';

import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { writeAudit } from '@/lib/data/audit';
import { withTransaction } from '@/lib/db/pool';
import { deleteVehicleImage } from '@/lib/storage/local-images';

const latestStatusAudit = `
  select id, user_id, details from admin_audit_logs
  where entity_type = 'car' and entity_id = c.id and action in ('car.create', 'car.update')
  order by id desc limit 1
`;

export async function getArchiveDeadline(client: PoolClient, carId: string, alreadyArchived: boolean) {
  // Old archive audits have no deadline. An explicit archive starts their retention period.
  const result = await client.query<{ expires_at: Date }>(
    `select coalesce(
       case when $2 and audit.details->>'status' = 'archived'
         then (audit.details->>'archiveExpiresAt')::timestamptz end,
       ((statement_timestamp() at time zone 'Asia/Shanghai') + interval '3 months') at time zone 'Asia/Shanghai'
     ) as expires_at
     from cars c left join lateral (${latestStatusAudit}) audit on true where c.id = $1`,
    [carId, alreadyArchived],
  );
  return result.rows[0].expires_at;
}

export async function expireArchivedCars() {
  return withTransaction(async (client) => {
    const candidates = await client.query<{ id: string }>(
      `select c.id from cars c join lateral (${latestStatusAudit}) audit on true
       where c.status = 'archived' and audit.details->>'status' = 'archived'
         and (audit.details->>'archiveExpiresAt')::timestamptz <= statement_timestamp()
       order by (audit.details->>'archiveExpiresAt')::timestamptz, c.id
       limit 50 for update of c skip locked`,
    );
    if (!candidates.rowCount) return 0;

    // Read the audit again after acquiring row locks in case a concurrent save changed the deadline.
    const expired = await client.query<{ id: string; user_id: string }>(
      `select c.id, audit.user_id from cars c join lateral (${latestStatusAudit}) audit on true
       where c.id = any($1::uuid[]) and c.status = 'archived' and audit.details->>'status' = 'archived'
         and (audit.details->>'archiveExpiresAt')::timestamptz <= statement_timestamp()`,
      [candidates.rows.map(({ id }) => id)],
    );

    for (const { id, user_id } of expired.rows) {
      const queued = await client.query<{ storage_path: string }>(
        `insert into storage_cleanup_queue(storage_path)
         select storage_path from car_images where car_id = $1
         on conflict (storage_path) do update set storage_path = excluded.storage_path
         returning storage_path`,
        [id],
      );
      await client.query("delete from cars where id = $1 and status = 'archived'", [id]);
      await writeAudit(client, user_id, 'car.archive.expire', 'car', id, {
        imageCount: queued.rows.length,
        storagePaths: queued.rows.map(({ storage_path }) => storage_path),
      });
    }
    return expired.rows.length;
  });
}

export async function cleanExpiredCarImages() {
  await withTransaction(async (client) => {
    const queued = await client.query<{ storage_path: string }>(
      `select q.storage_path from storage_cleanup_queue q
       where not exists (select 1 from car_images i where i.storage_path = q.storage_path)
         and exists (
           select 1 from admin_audit_logs a
           where a.entity_type = 'car' and a.action = 'car.archive.expire' and a.details->'storagePaths' ? q.storage_path
         )
       order by q.updated_at, q.storage_path limit 100 for update of q skip locked`,
    );
    for (const { storage_path } of queued.rows) {
      try {
        await deleteVehicleImage(storage_path);
      } catch (error) {
        await client.query(
          `update storage_cleanup_queue set attempts = attempts + 1, last_error = $2 where storage_path = $1`,
          [storage_path, error instanceof Error ? error.message.slice(0, 1000) : String(error).slice(0, 1000)],
        );
        continue;
      }
      await client.query('delete from storage_cleanup_queue where storage_path = $1', [storage_path]);
    }
  });
}

export async function startArchiveCleanup() {
  // The self-hosted release script writes this after packaging. Builds and preview servers lack it.
  const release = await readFile('.release-sha', 'utf8').catch(() => '');
  if (!/^[0-9a-f]{40}$/.test(release.trim())) return;

  async function run() {
    try {
      const expired = await expireArchivedCars();
      if (expired) console.info(`已自动删除 ${expired} 辆到期下架车辆。`);
      await cleanExpiredCarImages();
    } catch (error) {
      console.error('下架车辆到期清理失败', error);
    } finally {
      setTimeout(run, 15 * 60 * 1000).unref();
    }
  }

  void run();
}

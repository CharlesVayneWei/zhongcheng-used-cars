export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs' || process.env.NODE_ENV !== 'production'
      || !process.env.DATABASE_URL || process.env.NEXT_PUBLIC_DEMO_MODE === 'true') return;

  const { startArchiveCleanup } = await import('@/lib/data/archived-cars');
  await startArchiveCleanup();
}

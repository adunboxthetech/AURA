import type { DocType } from '../types/contracts';

export type Plan = {
  ticket: string;
  url: string | null;
  urls?: string[];
  expires_in_seconds?: number;
};
export type Job = {
  key: string; owner: string; workspace: string; file: File; docType: DocType;
  created: number; finishing?: boolean;
  stage?: { plan: Plan; until: number; digest: string; size: number; saved: number[] };
};

async function access<T>(fn: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('aura-pending-v1', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('uploads', { keyPath: 'key' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('uploads', 'readwrite');
      const request = fn(tx.objectStore('uploads'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
export const forget = (key: string) => access(s => s.delete(key));
export const persist = (job: Job) => access(s => s.put(job));
export async function pending(owner: string, workspace?: string, purge = false) {
  const rows: Job[] = await access(s => s.getAll());
  const jobs: Job[] = [];
  for (const row of rows) {
    const matches = row.owner === owner && (!workspace || workspace === row.workspace);
    if (Date.now() - row.created > 86400000 || (matches && purge)) await forget(row.key);
    else if (matches) jobs.push(row);
  }
  return jobs;
}

export function reusable(job: Job, digest: string, size: number, host: string) {
  const s = job.stage;
  if (!host || !s || s.until <= Date.now() || s.digest !== digest || s.size !== size) return;
  const urls = s.plan.urls ?? (s.plan.url ? [s.plan.url] : []);
  if (!s.plan.ticket || urls.length > 40) return;
  if (urls.every(raw => {
    let url: URL;
    try { url = new URL(raw); } catch { return false; }
    return url.protocol === 'https:' && url.host === host && !url.username && !url.password &&
      url.pathname.split('/').some(part => part === s.plan.ticket || part === s.plan.ticket + '.pdf');
  })) return s.plan;
}

// Serialize across tabs. A finish can commit even if its HTTP response is lost.
export async function runJob<T>(job: Job, restoring: boolean, active: () => boolean,
  upload: (job?: Job) => Promise<T>, warn: (text: string) => void): Promise<T | undefined> {
  if (!navigator.locks) {
    if (restoring || !active()) return;
    warn('Automatic recovery unavailable. Keep this tab open until upload finishes.');
    return upload();
  }
  const run = async () => {
    if (!active()) return;
    if (restoring) {
      const current = (await pending(job.owner, job.workspace)).find(j => j.key === job.key);
      if (!current || !active()) return;
      job = current;
    }
    if (job.finishing) {
      warn('Upload confirmation was interrupted. Check Sources before uploading again.');
      await forget(job.key);
      return;
    }
    try { await persist(job); }
    catch {
      warn('Device storage unavailable. Keep this tab open until upload finishes.');
      if (active()) return upload();
      return;
    }
    try {
      if (!active()) return;
      return await upload(job);
    } catch (e) {
      const rateLimited =
        typeof e === 'object' && e !== null && 'status' in e && (e as { status?: number }).status === 429;
      if (active() && !job.finishing && (e instanceof TypeError || !navigator.onLine || rateLimited)) {
        warn(
          rateLimited
            ? 'Sync paused (rate limited). Wait a moment and reopen this space to finish.'
            : 'Sync paused. Reconnect or reopen this space to resume.',
        );
        return;
      }
      await forget(job.key);
      throw e;
    } finally {
      if (job.finishing || !active()) {
        // A local cleanup failure cannot turn a committed upload into a failed one.
        // The persisted finishing marker blocks replay on the next visit.
        await forget(job.key).catch(() => {
          if (active()) warn('Check Sources before retrying. Device cleanup was interrupted.');
        });
      }
    }
  };
  return navigator.locks.request(job.key, run);
}

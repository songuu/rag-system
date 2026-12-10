import { rename } from 'node:fs/promises';
import { setTimeout as waitForFileRelease } from 'node:timers/promises';

export async function renameDurableFile(source: string, target: string): Promise<void> {
  // Windows readers may briefly deny delete sharing. Keep the same atomic
  // rename under the caller's lock; unlinking the target would expose a gap.
  for (let retry = 0; ; retry += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (
        process.platform !== 'win32'
        || !(error instanceof Error)
        || !('code' in error)
        || !['EPERM', 'EACCES', 'EBUSY'].includes(String(error.code))
        || retry >= 7
      ) throw error;
      await waitForFileRelease(20 * 2 ** retry);
    }
  }
}

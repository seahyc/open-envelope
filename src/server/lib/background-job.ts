import { logger } from './logger.js';

/** Runs one background job. A failure is logged and never reaches the process or the next job. */
export async function runBackgroundJob(name: string, job: () => unknown): Promise<void> {
  try {
    await job();
  } catch (error) {
    logger.error('Background job failed', {
      job: name,
      error: error instanceof Error ? error.message : String(error),
      code: (error as { code?: unknown } | null)?.code,
    });
  }
}

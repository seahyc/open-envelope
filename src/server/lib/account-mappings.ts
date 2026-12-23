import { existsSync, readFileSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import type { AccountMapping } from '../services/pipeline-service.js';
import { logger } from './logger.js';

/** Which account a statement folder or an account hint belongs to, from accounts.yaml. */
export function loadAccountMappings(path: string = process.env.ACCOUNTS_CONFIG || 'accounts.yaml'): AccountMapping[] {
  if (!existsSync(path)) {
    logger.warn(`accounts.yaml not found at ${path}`);
    return [];
  }
  try {
    const parsed = parseYaml(readFileSync(path, 'utf-8')) as { accounts?: AccountMapping[] };
    return parsed?.accounts || [];
  } catch (error) {
    logger.error('Failed to load accounts.yaml', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
}

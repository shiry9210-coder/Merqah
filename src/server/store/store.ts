import { isPostgresConfigured } from '../../db/connection.js';
import { mirqahStore as localMirqahStore } from './repository.js';
import { postgresMirqahStore, type PostgresMirqahStore } from './postgresRepository.js';

/**
 * Authoritative runtime store selector:
 * - Whenever DATABASE_URL is configured (Neon PostgreSQL 16/18 + pgvector), ALL operations
 *   execute live against PostgreSQL with FORCE RLS and least-privilege role transactions.
 * - Falls back to local preview store ONLY when DATABASE_URL is absent.
 */
export function getActiveStore(): PostgresMirqahStore {
  if (isPostgresConfigured()) {
    return postgresMirqahStore;
  }
  return localMirqahStore as unknown as PostgresMirqahStore;
}

export const activeStore: PostgresMirqahStore = new Proxy({} as PostgresMirqahStore, {
  get(_target, prop, receiver) {
    const impl = getActiveStore();
    const val = Reflect.get(impl, prop, receiver);
    return typeof val === 'function' ? val.bind(impl) : val;
  },
});

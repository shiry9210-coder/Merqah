export interface ObjectStoragePutInput {
  ownerId: string;
  sourceId: string;
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

export interface ObjectStorageRef {
  storageProvider: 'none' | 'r2' | 's3' | 'b2' | 'gcs';
  storageKey: string | null;
}

/**
 * Storage abstraction port so Cloudflare R2 (or S3/B2/GCS) can be enabled
 * in Phase 2 without rewriting any application routes or database schema.
 */
export interface ObjectStoragePort {
  readonly provider: 'none' | 'r2' | 's3' | 'b2' | 'gcs';
  putObject(input: ObjectStoragePutInput): Promise<ObjectStorageRef>;
  deleteObject(storageKey: string): Promise<void>;
}

/**
 * Phase 1 adapter: permanent external object storage (Cloudflare R2) is intentionally
 * deferred. We do NOT persist originals onto ephemeral container disk and claim
 * permanent storage; only extracted text, chunks, locators, metadata, and SHA-256
 * hashes are persisted until R2 is activated.
 */
export class DeferredObjectStorageAdapter implements ObjectStoragePort {
  public readonly provider = 'none' as const;

  async putObject(_input: ObjectStoragePutInput): Promise<ObjectStorageRef> {
    return {
      storageProvider: 'none',
      storageKey: null,
    };
  }

  async deleteObject(_storageKey: string): Promise<void> {
    // No-op while external object storage is deferred.
  }
}

export const objectStorage: ObjectStoragePort = new DeferredObjectStorageAdapter();

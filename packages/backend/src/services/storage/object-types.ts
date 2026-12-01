/**
 * The shapes of the object store (`object-storage.ts`), shared by both of its
 * editions: the object store in the cloud, a folder in the local edition. They follow the object store's
 * own, since the folder store copies the object store's behaviour (ETags, byte-order keys,
 * a page at a time).
 */

export interface UploadFileParams {
  key: string;
  body: Buffer | Uint8Array | string;
  contentType?: string;
  metadata?: Record<string, string>;
  tags?: Record<string, string>;
  acl?: 'private' | 'public-read' | 'public-read-write' | 'authenticated-read';
}

/** One stored object, as a listing or a metadata read returns it. */
export interface StoredObject {
  key: string;
  size: number;
  lastModified: Date;
  etag: string;
  contentType?: string;
  storageClass?: string;
  metadata?: Record<string, string>;
}

export interface ListObjectsParams {
  prefix?: string;
  maxKeys?: number;
  continuationToken?: string;
  delimiter?: string;
}

export interface ListObjectsResponse {
  objects: StoredObject[];
  isTruncated: boolean;
  nextContinuationToken?: string;
  commonPrefixes?: string[];
}

export interface CopyObjectParams {
  sourceKey: string;
  destinationKey: string;
  sourceBucket?: string;
  metadata?: Record<string, string>;
  metadataDirective?: 'COPY' | 'REPLACE';
}

export interface PutObjectConditionalParams {
  key: string;
  body: string | Buffer;
  contentType?: string;
  /** Update-mode: write only if the stored object's ETag matches. */
  ifMatch?: string;
  /** Create-mode: pass `'*'` to write only if no object exists at `key`. */
  ifNoneMatch?: '*';
}

export interface GetObjectWithEtagResult {
  body: Buffer;
  etag: string;
}

/**
 * A conditional write whose condition did not hold (the object store answers HTTP 412; the
 * folder store throws the same). Callers that manage optimistic concurrency
 * (the Knowledge Graph manifest writer) catch it to refetch and retry.
 */
export class StorePreconditionFailedError extends Error {
  readonly code = 'STORE_PRECONDITION_FAILED';
  constructor(public readonly key: string) {
    super(`the object store precondition failed for key "${key}"`);
    this.name = 'StorePreconditionFailedError';
  }
}

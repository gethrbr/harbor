import type {
  CopyObjectParams,
  GetObjectWithEtagResult,
  ListObjectsParams,
  ListObjectsResponse,
  PutObjectConditionalParams,
  StoredObject,
  UploadFileParams,
} from './object-types';

/**
 * The object store the knowledge graph and other server paths read and write.
 *
 * The hosted edition serves it from its object store, the local edition from a folder
 * (`LocalFolderStorage`). Both pass `__tests__/services/object-storage.contract.test.ts`.
 *
 * Only the object methods are here. Presigned links and browser uploads
 * (avatars, attachments, branding) stay on the cloud storage service and are cloud only.
 *
 * Keep the two in step: an ETag is the quoted MD5 of the body, as the object store returns
 * it for a single-part upload, and a missing key reads as `null` from
 * `getObjectWithEtag` and `headObjectEtag` but throws from `downloadFile` and
 * `getFileMetadata`.
 */
export interface ObjectStorage {
  /** Throws at boot when the store cannot be used, naming the fix. */
  verifyBucketReachable(): Promise<void>;
  uploadFile(params: UploadFileParams): Promise<string>;
  /** Throws `StorePreconditionFailedError` when the condition does not hold. */
  putObjectConditional(
    params: PutObjectConditionalParams
  ): Promise<{ etag: string }>;
  getObjectWithEtag(key: string): Promise<GetObjectWithEtagResult | null>;
  headObjectEtag(key: string): Promise<string | null>;
  downloadFile(key: string): Promise<Buffer>;
  /** Deleting a key that does not exist succeeds, as in the object store. */
  deleteFile(key: string): Promise<void>;
  deleteFiles(keys: string[]): Promise<void>;
  purgePrefix(prefix: string): Promise<number>;
  fileExists(key: string): Promise<boolean>;
  getFileMetadata(key: string): Promise<StoredObject>;
  /** Keys in byte order, a page at a time, like `ListObjectsV2`. */
  listObjects(params?: ListObjectsParams): Promise<ListObjectsResponse>;
  copyFile(params: CopyObjectParams): Promise<void>;
}

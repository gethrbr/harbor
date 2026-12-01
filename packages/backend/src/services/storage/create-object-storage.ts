import { LocalFolderStorage } from './local-folder-storage';
import type { ObjectStorage } from './object-storage';

/**
 * A new object store: a folder on this machine.
 */
export function createObjectStorage(): ObjectStorage {
  return new LocalFolderStorage();
}

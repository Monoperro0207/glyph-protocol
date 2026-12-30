import type { KeyRegistry } from '@glyphp/types'
import { type FileStoreOptions, LockedJsonMapFile } from './file-pin-store.js'

/**
 * Remembers the last key registry accepted from each server, so that a client
 * notices after a restart when a server hides a revocation it already published
 * (see the `keyRegistryStore` option of `GlyphClient`). `url` is the address of
 * the registry.
 */
export interface KeyRegistryStore {
  get(url: string): Promise<KeyRegistry | undefined>
  /**
   * Atomic read-decide-write: stores what `fn` returns for the registry stored
   * now. When `fn` throws, nothing is written and the error is passed on.
   */
  update(url: string, fn: (current: KeyRegistry | undefined) => KeyRegistry): Promise<void>
}

/**
 * A {@link KeyRegistryStore} in a single JSON file
 * (`{ version: 1, registries: { [url]: KeyRegistry } }`) that any number of
 * processes can share, with the guarantees of `FilePinStore`: locked, atomic
 * writes, and a file that cannot be parsed fails closed with a `StoreFileError`.
 *
 * If a server starts over with an unrelated registry on purpose, delete its
 * entry from the file after checking with the provider.
 */
export class FileKeyRegistryStore implements KeyRegistryStore {
  private readonly file: LockedJsonMapFile<KeyRegistry>

  constructor(path: string, options?: FileStoreOptions) {
    if (!path) throw new Error('FileKeyRegistryStore requires a file path')
    this.file = new LockedJsonMapFile<KeyRegistry>(path, 'registries', 'key-registry', options)
  }

  async get(url: string): Promise<KeyRegistry | undefined> {
    return (await this.file.read()).get(url)
  }

  async update(url: string, fn: (current: KeyRegistry | undefined) => KeyRegistry): Promise<void> {
    await this.file.update((registries) => {
      registries.set(url, fn(registries.get(url)))
    })
  }
}

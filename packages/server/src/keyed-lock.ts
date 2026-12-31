/**
 * Runs the tasks that share a key one at a time, in the order they were
 * submitted. Tasks with different keys do not wait for each other. It only
 * covers this process.
 */
export class KeyedLock {
  /** Per key, settles when the last task submitted for it is done. */
  private tails = new Map<string, Promise<void>>()

  /** Keys with a task running or waiting. */
  get size(): number {
    return this.tails.size
  }

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(task)
    const release = () => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
    // Settles even if the task throws, so the next one in line still runs.
    const tail: Promise<void> = result.then(release, release)
    this.tails.set(key, tail)
    return result
  }
}

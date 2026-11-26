import { availableParallelism } from 'node:os'

/**
 * Run `task` over every item, keeping at most `limit` in flight, and return results in input order.
 *
 * Workers pull from one shared iterator, so a slow item never blocks the others.
 */
export async function mapConcurrent<Item, Result>(
  items: readonly Item[],
  task: (item: Item, index: number) => Promise<Result>,
  limit: number = availableParallelism(),
): Promise<Result[]> {
  const results: Result[] = new Array<Result>(items.length)
  const queue = items.entries()
  const workers = Math.max(1, Math.min(Math.floor(limit), items.length))

  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (const [index, item] of queue) {
        results[index] = await task(item, index)
      }
    }),
  )

  return results
}

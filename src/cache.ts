export type CacheLookup<TValue> =
  { readonly hit: true; readonly value: TValue } | { readonly hit: false };

export type RollingCache<TValue> = {
  set(key: string, value: TValue): void;
  /** Distinguishes a stored falsy value (`0`, `""`, `false`, `null`) from a miss. */
  lookup(key: string): CacheLookup<TValue>;
  get(key: string): TValue | null;
  getAll(): TValue[];
  reset(filter?: (value: TValue) => boolean): void;
  /**
   * Evicts the oldest evictable entries until the cache is within its
   * capacity, for when entries become evictable later than they were set.
   */
  trim(): void;
};

export type CreateCache<TValue> = (
  size: number,
  canEvict?: (value: TValue) => boolean,
  onRemove?: (value: TValue) => void,
) => RollingCache<TValue>;

// BigInt is not JSON-serializable; tag it so that 1n and "1" stay different keys
const keyReplacer = (_key: string, value: unknown): unknown =>
  typeof value === "bigint" ? { $bigint: value.toString() } : value;

/**
 * Encodes key parts as a string. Unlike `join("|")`, it keeps types and part
 * boundaries apart (`1` vs `"1"`, `["a|b"]` vs `["a", "b"]`) and encodes
 * objects by content, so equal objects share a key and different ones do not.
 * Parts must be JSON-serializable (no cycles).
 */
export const encodeCacheKey = (parts: readonly unknown[]): string =>
  JSON.stringify(parts, keyReplacer);

/** Like `encodeCacheKey`, but an empty array means "do not cache" (`null`). */
export const toCacheKey = (parts: readonly unknown[]): string | null =>
  parts.length === 0 ? null : encodeCacheKey(parts);

// A cache that stores nothing, shared by every root without a `cacheKey`: such
// a root never looks a key up, so a real cache would only cost memory.
const missed: CacheLookup<never> = { hit: false };
export const noCache: RollingCache<never> = {
  set: () => undefined,
  lookup: () => missed,
  get: () => null,
  getAll: () => [],
  reset: () => undefined,
  trim: () => undefined,
};

// rolling cache using Map insertion order: least recently used first.
// `onRemove` is called for every value that leaves the cache (eviction,
// `reset`, or replacement by a different value under the same key), so the
// owner can release what the value holds.
export const createCache = <TValue>(
  size: number,
  canEvict: (value: TValue) => boolean = () => true,
  onRemove: (value: TValue) => void = () => {},
): RollingCache<TValue> => {
  const capacity = Math.max(0, Math.floor(size));
  // values are boxed so that a stored `undefined` is not mistaken for a miss
  const map = new Map<string, { readonly value: TValue }>();

  // The oldest entry that may go, other than `keep`; stops at the first one.
  const oldestEvictable = (keep: string | undefined) => {
    for (const [candidateKey, candidate] of map) {
      if (candidateKey !== keep && canEvict(candidate.value)) {
        return { key: candidateKey, value: candidate.value };
      }
    }
    return undefined;
  };

  // Evicts the oldest evictable entries until within capacity. When nothing
  // may go, the cache stays past its capacity until entries become evictable
  // and `trim` (or the next `set`) runs again.
  const evictOverCapacity = (keep: string | undefined) => {
    while (map.size > capacity) {
      const victim = oldestEvictable(keep);
      if (!victim) break;
      map.delete(victim.key);
      onRemove(victim.value);
    }
  };

  const set = (key: string, value: TValue) => {
    if (capacity === 0) return;
    // If key exists, remove it so re-inserting moves it to the newest position
    const previous = map.get(key);
    if (previous) map.delete(key);
    map.set(key, { value });
    if (previous && previous.value !== value) onRemove(previous.value);
    // the entry just set is never evicted
    evictOverCapacity(key);
  };

  const trim = () => evictOverCapacity(undefined);

  const lookup = (key: string): CacheLookup<TValue> => {
    const entry = map.get(key);
    if (!entry) return { hit: false };
    // move to newest position (LRU behavior)
    map.delete(key);
    map.set(key, entry);
    return { hit: true, value: entry.value };
  };

  const get = (key: string): TValue | null => {
    const result = lookup(key);
    return result.hit ? result.value : null;
  };

  const reset = (filter?: (value: TValue) => boolean) => {
    // collect first, so `onRemove` sees the cache already without them
    const removed = Array.from(map.entries()).filter(
      ([, entry]) => !filter || filter(entry.value),
    );
    removed.forEach(([key]) => map.delete(key));
    removed.forEach(([, entry]) => onRemove(entry.value));
  };

  const getAll = (): TValue[] => {
    return Array.from(map.values(), (entry) => entry.value);
  };

  return { set, lookup, get, getAll, reset, trim };
};

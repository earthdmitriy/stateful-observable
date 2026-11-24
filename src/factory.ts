import {
  identity,
  map,
  merge,
  Observable,
  ObservableInput,
  ReplaySubject,
  Subject,
  Subscription,
  switchMap,
  takeUntil,
} from "rxjs";
import { createCache, encodeCacheKey } from "./cache";
import { combineStatefulObservables } from "./combineStatefulObservables";
import { fillStatefulObservable } from "./fillStatefulObservable";
import { keepSettled } from "./keepSettled";
import {
  onFirstInactiveWeak,
  separateSessions,
  switchOverlapping,
} from "./operators";
import { projection } from "./projection";
import { statefulRoot } from "./statefulObservable";
import type {
  ProjectCombine,
  ProjectManyCombine,
  ReloadOptions,
  StatefulObservable,
  StatefulObservableFactory,
  TmapOperator,
} from "./types";

// module level, so the logout watch does not close over a factory (see
// `onFirstInactiveWeak`)
const forgetOwnedEntries = (owner: { readonly forgetAll: () => void }) =>
  owner.forgetAll();

/**
 * Factory to create and reuse stateful observables with internal caching.
 * @param {Object} params - Configuration object.
 * @param {Function} params.loader - Loader function which must be provided for this parameter shape. It maps
 * an input to an ObservableInput of Response. The result will be consumed
 * and cached according to the cache settings.
 * @param {Function} [params.cacheKey] - Function to generate a cache key from an input. If not provided, the input itself
 * will be used as the cache key. The key is encoded as JSON, so object inputs are keyed by content; parts must be
 * JSON-serializable.
 * @param {number} [params.cacheSize=42] - Maximum number of cache entries to retain. Entries that have consumers
 * are not evicted, so the cache can temporarily hold more while that many streams are in use.
 * @param {Function} [params.mapOperator=switchMap] - Operator used to map input -> response observable.
 *
 * @returns {StatefulObservableFactory<Input, Response>} A factory for creating and reusing stateful observables.
 *
 * @example
 * const factory = statefulObservableFactory<number, Item>({
 *   loader: (id) => http.get<Item>(`/items/${id}`),
 *   cacheKey: (id) => [id], // cache by item ID
 *   cacheSize: 100, // retain up to 100 items in cache
 * });
 *
 * const itemObservable = factory.get(42); // get stateful observable for item ID 42
 * const anotherItemObservable = factory.get(42); // reuses cached observable for item ID 42
 *
 * // reset cache entries with no active subscribers
 * factory.reset(false);
 *
 * // force reset all cache entries
 * factory.reset(true);
 *
 * // an input-driven stream that shows the same entries as `get`
 * const item$ = factory.project(id$); // id$: Observable<number>
 */
export const statefulObservableFactory = <Input, Response>(params: {
  /**
   * Loader function which must be provided for this parameter shape. It maps
   * an input to an ObservableInput of Response. The result will be consumed
   * and cached according to the cache settings.
   */
  loader: (input: Input) => ObservableInput<Response>;

  /**
   * Option to temporary shut down observable.
   * While `false` (inactive) stateful observable will keep all subscriptions alive, but won't emit any events on them
   * Use it temporarily disable dataflow in case if user logged out, auth token expired and waiting for renewal, or sometging else.
   */
  active?: Observable<boolean>;

  /**
   * Whether an entry stays connected to its loader after its last consumer
   * leaves.
   *
   * - `true` (default): the entry disconnects, so a load still in flight is
   *   cancelled. A load that has completed is kept: a consumer that comes back
   *   gets that value synchronously, with no new request. A loader that has
   *   not completed (a stream, or a request cut off) starts again.
   * - `false`: the entry stays connected until it leaves the cache, so a load
   *   in flight runs to the end and a streaming loader keeps emitting. Use it
   *   for live streams, prefetching, or work that must finish.
   *
   * Either way a kept value is dropped by `reload()`, by `active: false`, and
   * when the entry leaves the cache (`cacheSize`, `reset`). Errors are not kept.
   */
  refCount?: boolean;

  /**
   * Function to generate a cache key from an input. If not provided, the input itself
   * will be used as the cache key.
   * @param i
   * @returns
   */
  cacheKey?: (i: Input) => any[];

  /**
   * Maximum number of cache entries to retain. See `ParamsWithInput`.
   */
  cacheSize?: number;

  /**
   * Operator used to map input -> response observable. Defaults to `switchMap`.
   */
  mapOperator?: TmapOperator;

  /**
   * A name for debugging, given to every entry and to the streams made with
   * `project` and `projectMany`, so it shows in logs and `reload({ where })`
   * can match it. Default: "unnamed".
   */
  name?: string;
}): StatefulObservableFactory<Input, Response> => {
  type Entry = {
    readonly stream: StatefulObservable<Response>;
    readonly hasSubscribers: () => boolean;
    readonly isFresh: () => boolean;
    /** Drops the value of the last completed load. */
    readonly forget: () => void;
    /** Ends the entry's subscriptions once it has left the cache. */
    readonly dispose: () => void;
  };
  // Entries with consumers are never evicted, so a live stream is not
  // duplicated by the next `get` for its key. A new entry is also kept for one
  // tick, so a burst of `get` calls (one render pass) cannot evict an entry
  // before its consumer subscribes.
  const cache = createCache<Entry>(
    params.cacheSize ?? 42,
    (entry) => !entry.hasSubscribers() && !entry.isFresh(),
    (entry) => entry.dispose(),
  );
  // Entries become evictable later than they are set (a new entry is fresh for
  // one tick, an entry in use has consumers), so the cache is trimmed again
  // then, instead of waiting for the next new key.
  const trimCache = () => cache.trim();
  const complete$ = new Subject<void>();
  const refCount = params.refCount ?? true;
  const keyOf = params.cacheKey ?? ((x: Input) => [x]);
  const name = params.name ?? "unnamed";
  // The keys of a projected value, to tell a value that needs other entries
  // from one that only carries other data; `undefined` when `key` or
  // `cacheKey` throws, so the projection opens it and reports the throw.
  const signatureOf = (keys: () => unknown[]): string | undefined => {
    try {
      return encodeCacheKey(keys());
    } catch {
      return undefined;
    }
  };

  // Kept values may belong to the previous user, so they are dropped on the
  // first `active: false`, also when no entry is subscribed (then the entries
  // do not see `active`). One watch for the whole factory, held only while
  // some entry may keep a value; it ends on the first `false`.
  // The watch holds the entries weakly: a factory that nobody keeps any more is
  // collected with its kept values, and its watch ends, instead of staying
  // alive through `active$` until the next logout.
  let logoutWatch: Subscription | undefined;
  const entriesOwner = {
    forgetAll: () => cache.getAll().forEach((entry) => entry.forget()),
  };
  const watchInactivity = () => {
    if (!params.active || (logoutWatch && !logoutWatch.closed)) return;
    logoutWatch = onFirstInactiveWeak(
      separateSessions(params.active),
      entriesOwner,
      forgetOwnedEntries,
    );
  };

  const get = (input: Input): StatefulObservable<Response> => {
    const key = encodeCacheKey(keyOf(input));
    const cached = cache.lookup(key);
    if (cached.hit) return cached.value.stream;

    // Counts consumers of the returned stream (and of streams derived from
    // it). It is counted after the shared cache, so with `refCount: false` a
    // kept source does not count as a consumer.
    let consumers = 0;
    // A completed load is kept and served to the next subscriber; a load in
    // flight is cancelled when the last subscriber leaves.
    const { loader, forget } = keepSettled(params.loader, watchInactivity);
    // The entry is one node built from the root's parts, not a root node
    // wrapped in another: the root's raw stream is not shared on its own, so
    // the entry's `refCount` decides when the loader and `active` are released.
    const root = statefulRoot<Input, Response>(
      {
        // one value, never completes
        input: new Observable<Input>((subscriber) => subscriber.next(input)),
        loader,
        mapOperator: params.mapOperator,
        name,
        active: params.active,
        refCount,
      },
      // The entry drops its kept value itself when it goes inactive: a session
      // switch (`true` after `true`) is `false` and `true` in one call, and the
      // entry must not serve the previous user's value to the `true`, which it
      // would if only the factory's watch, subscribed later, dropped it.
      forget,
    );
    // With `refCount: false` the node stays connected after its consumers
    // leave, so it is ended when the entry leaves the cache, and a reference to
    // it kept elsewhere cannot connect it again (the subject replays). With
    // `refCount: true` it disconnects on its own and may connect again, so
    // nothing needs ending.
    const removed$ = new ReplaySubject<void>(1);
    // as a root does: only a reload that reaches this entry drops its value
    const reload: StatefulObservable<Response>["reload"] = (options) => {
      if (!options?.where && !options?.path?.length) forget();
      root.reload(options);
    };
    // End the raw stream when the factory is force-reset or the entry leaves the
    // cache. This has to be done on the raw stream: a `takeUntil` passed to
    // `.pipe(...)` only ends the operator pipeline, which does not complete the
    // node's consumers. Ending it also unsubscribes the loader and `active`.
    const stream = fillStatefulObservable<Response, unknown>({
      raw: root.raw.pipe(takeUntil(merge(complete$, removed$))),
      name: root.name,
      meta: root.meta,
      internalMeta: root.internalMeta,
      index: -1, // will be incremented to 0 in fillStatefulObservable
      reload,
      refCount,
      trackConsumers: {
        onSubscribe: () => consumers++,
        onEnd: () => {
          consumers--;
          // the entry may be evictable now; a microtask later, so a consumer
          // that subscribes again in the same tick keeps it
          if (consumers === 0) queueMicrotask(trimCache);
        },
      },
    });
    let fresh = true;
    queueMicrotask(() => {
      fresh = false;
      // entries set within one tick could not evict each other while fresh
      trimCache();
    });
    cache.set(key, {
      stream,
      hasSubscribers: () => consumers > 0,
      isFresh: () => fresh,
      forget,
      dispose: () => {
        // a reference kept elsewhere must not serve it after a logout
        forget();
        if (refCount) return;
        removed$.next();
        removed$.complete();
      },
    });
    return stream;
  };

  // The overloads of `project` and `projectMany` are declared on
  // `StatefulObservableFactory`; with no `combine`, `Result` is `never`, so the
  // value is `Response` (`Response[]`).
  //
  // A projection always releases when its last subscriber leaves. Keeping a
  // loaded value is the job of the entry, per the factory's `refCount`: a
  // projection that stayed connected would count as a consumer of its entry
  // for good, and the entry could never be reset or evicted.

  function project<Item extends Input, Result = never>(
    input: Observable<Item>,
    options?: {
      readonly key?: (item: Item) => Input;
      readonly combine?: ProjectCombine<Item, Response, Result>;
    },
  ): StatefulObservable<Result | Response> {
    const select = options?.key ?? identity;
    return projection({
      input,
      signatureOf: (item) => signatureOf(() => keyOf(select(item))),
      open: (item, watch) => {
        const entry = get(select(item));
        return { source: entry, release: watch(entry) };
      },
      combine: options?.combine,
      switcher: params.mapOperator ?? switchMap,
      complete$,
      name,
    });
  }

  function projectMany<Item extends Input, Result = never>(
    input: Observable<readonly Item[]>,
    options?: {
      readonly key?: (item: Item) => Input;
      readonly combine?: ProjectManyCombine<Item, Response, Result>;
    },
  ): StatefulObservable<Result | Response[]> {
    const select = options?.key ?? identity;
    return projection({
      input,
      signatureOf: (items) =>
        signatureOf(() => items.map((item) => keyOf(select(item)))),
      open: (items, watch) => {
        if (items.length === 0) return { value: [] };
        // one source per key: an entry shown at several positions is
        // subscribed once, so its new value reaches every position at once
        // (two subscriptions would get it one after another, and the list
        // would briefly show the new value next to the old one)
        const keys = items.map((item) => encodeCacheKey(keyOf(select(item))));
        const firstIndexes = keys.flatMap((key, i) =>
          keys.indexOf(key) === i ? [i] : [],
        );
        const positions = keys.map((key) =>
          firstIndexes.findIndex((i) => keys[i] === key),
        );
        const entries = firstIndexes.map((i) => get(select(items[i])));
        // before combining: the combination reads the entries' meta lists
        const unwatch = entries.map((entry) => watch(entry));
        const release = () => unwatch.forEach((remove) => remove());
        const combined = combineStatefulObservables(
          entries,
          (results) => results,
        );
        if (entries.length === items.length)
          return { source: combined, release };
        const byPosition = combined
          .pipeValue(map((results) => positions.map((p) => results[p])))
          .pipeError(map((errors) => positions.map((p) => errors[p])));
        return {
          source: {
            ...byPosition,
            // `path` counts positions in the list; the combination counts keys
            reload: (options?: ReloadOptions) => {
              const [head, ...tail] = options?.path ?? [];
              byPosition.reload(
                head === undefined
                  ? options
                  : { ...options, path: [positions[head] ?? -1, ...tail] },
              );
            },
          },
          release,
        };
      },
      combine: options?.combine,
      // an entry in both lists keeps its load in flight
      switcher: switchOverlapping,
      complete$,
      name,
    });
  }

  const reset = (force: boolean) => {
    // complete all existing streams if force reset
    if (force) complete$.next();
    // by default only reset entries with no subscribers
    cache.reset(force ? undefined : (entry) => !entry.hasSubscribers());
    if (cache.getAll().length === 0) logoutWatch?.unsubscribe();
  };

  const reload = () => {
    cache.getAll().forEach(({ stream }) => {
      stream.reload();
    });
  };

  return { get, project, projectMany, reset, reload };
};

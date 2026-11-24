import {
  BehaviorSubject,
  combineLatest,
  defer,
  from,
  isObservable,
  Observable,
  of,
  Subscription,
  switchMap,
  tap,
} from "rxjs";
import { createCache, noCache, toCacheKey } from "./cache";
import type { RollingCache } from "./cache";
import { fillStatefulObservable } from "./fillStatefulObservable";
import {
  catchResponseError,
  loadingUnlessSync,
  onFirstInactiveWeak,
  separateSessions,
} from "./operators";
import { inactiveEvent, serializeResponse } from "./response-container";
import {
  ParamsWithInput,
  ParamsWithLoader,
  ReloadOptions,
  StatefulObservable,
  StatefulObservableParams,
} from "./types";

// module level, so the idle watch does not close over a stream (see
// `onFirstInactiveWeak`)
const resetOwnedCache = (owner: { readonly reset: () => void }) =>
  owner.reset();

const expandInput = <Input, Response, Meta>(
  params: StatefulObservableParams<Input, Response, Meta>,
):
  | ParamsWithInput<Input, Response, Meta>
  | ParamsWithLoader<Input, Response, Meta> => {
  if (typeof params === "function") return { loader: params };
  if (isObservable(params)) return { input: params };
  return params;
};

/**
 * Create a stateful wrapper around an RxJS data flow.
 *
 * This factory accepts a configuration object with one of two shapes:
 *  - `ParamsWithInput` — you provide an `input: Observable<Input>` and an
 *    optional `loader` that maps each input to a response; or
 *  - `ParamsWithLoader` — you provide a `loader` and `input` is optional. In
 *    this mode a default single trigger is used when `input` is not supplied.
 *
 * The created `StatefulObservable` exposes:
 *  - `subscribe(params)` — subscribe to the underlying raw observable,
 *  - `value$` — successful values only,
 *  - `error$` — error payloads only,
 *  - `pending$` — boolean loading indicator,
 *  - `reload()` — trigger to re-run the loader for the current input,
 *  - `pipe` / `pipeValue` / `pipeError` helpers for composing further operators.
 *
 * @template Input - input value type (the type emitted by `input` when provided)
 * @template Response - response value type produced by the loader (or the same as Input when no loader is used)
 * @param {ParamsWithInput<Input, Response> | ParamsWithLoader<Input, Response>} options - Configuration object.
 * @param {Observable<Input>} [options.input] - Source observable that drives requests. If omitted and a `loader` is provided,
 *   the implementation will use a single trigger so the loader still runs when subscribed or reloaded.
 * @param {(input: Input) => ObservableInput<Response>} [options.loader] - Optional function that maps an input to an observable (eg. HTTP request). If omitted the input value itself is used as the response.
 * @param {TmapOperator} [options.mapOperator=switchMap] - Operator used to map each input to a response observable. Defaults to `switchMap`.
 * @param {(i: Input) => any[]} [options.cacheKey] - Optional cache key generator. Return an array of JSON-serializable values; it is encoded as JSON to form the cache key. An empty array skips caching.
 *   When the returned array is falsy or empty the value is not cached. When a truthy key is produced successful responses are cached and reused for identical keys.
 * @param {number} [options.cacheSize=42] - Maximum number of entries retained in the internal LRU-like cache.
 * @param {string} [options.name] - Optional name for debugging/logging purposes.
 * @param {LogInput<Input> & LogResponse<Response>} [options.log] - Optional logging function to log inputs and outputs of the stream.
 * @returns {StatefulObservable<Response, Error = unknown>} A stateful observable exposing typed streams and helpers.
 *
 * @remarks
 * - Errors thrown by the source or loader are converted to `ResponseError` values so the stream does not error out.
 * - A loading sentinel is emitted while an async loader is in-flight.
 * - Caching is optional and controlled by `cacheKey` + `cacheSize`.
 *
 * @example
 * const stream = statefulObservable({
 *   input: myId$,
 *   loader: id => http.get(`/items/${id}`),
 *   cacheKey: id => [id],
 *   cacheSize: 100,
 * });
 *
 * // Shorthand example without input observable:
 * const stream = statefulObservable(() => http.get("/items"));
 * // equal to
 * const stream = statefulObservable({
 *   loader: () => http.get("/items"),
 * });
 *
 * // Shorthand example without loader:
 * const stream = statefulObservable(myInput$);
 * // equal to
 * const stream = statefulObservable({
 *   input: myInput$,
 * });
 *
 * // use combineStatefulObservables instead of combineLatest
 * // resulting statefulObservable will merge pending, error, and value streams properly
 * const combined = combineStatefulObservables(
 *  [stream1,stream2, streamX],
 *  // tuple of values - type safe
 *  ([value1, value2, valueX]) => ({ value1, value2, valueX })
 * )
 *
 * More examples:
 * @see https://github.com/earthdmitriy/stateful-observable/blob/main/docs/recipes/README.md
 */
export const statefulObservable = <Input, Response = Input, Meta = undefined>(
  options: StatefulObservableParams<Input, Response, Meta>,
): StatefulObservable<Response, unknown, Meta> => {
  const root = statefulRoot(options);
  return fillStatefulObservable<Response, unknown, Meta>({
    ...root,
    index: -1, // will be incremented to 0 in fillStatefulObservable
  });
};

/**
 * Internal. The parts of a root node before it becomes a `StatefulObservable`:
 * its raw stream, its reload and its meta list. `statefulObservable` turns
 * them into a node; `statefulObservableFactory` builds its entries from them
 * directly, so an entry is one node and not a node wrapped in another.
 */
export const statefulRoot = <Input, Response = Input, Meta = undefined>(
  options: StatefulObservableParams<Input, Response, Meta>,
  // internal: runs when the root goes inactive, before a session switch
  // (`true` after `true`) restarts it; a factory entry drops its kept value here
  onInactive?: () => void,
) => {
  const expanded = expandInput(options);
  const {
    input,
    active,
    loader,
    mapOperator = switchMap,
    cacheKey = () => [] as never[], // an empty key skips caching
    cacheSize = 42,
    meta,
    name = "unnamed",
    log,
    refCount = true,
  } = expanded;
  // without a `cacheKey` nothing is cached: no cache is created, and there is
  // nothing to drop at logout
  const hasResultCache = expanded.cacheKey !== undefined;

  const source$ = input ?? of(true as Input);
  // A new cache on `cache$` is also what re-runs the loader on `reload()`, so
  // the subject stays even without a `cacheKey`; only the cache is skipped.
  const emptyCache: RollingCache<Response> = noCache;
  const newCache = (): RollingCache<Response> =>
    hasResultCache ? createCache<Response>(cacheSize) : emptyCache;
  const cache$ = new BehaviorSubject(newCache());
  const resetCache = () => cache$.next(newCache());

  const makeObservableInput = (input: Input) =>
    loader ? loader(input) : of(input as unknown as Response);

  const valueOrError$ = combineLatest([source$, cache$]).pipe(
    mapOperator(([input, cache]) => {
      if (log) log({ input }, name, 0);
      // `defer` turns a synchronous throw (in `cacheKey`, in key encoding or
      // in the loader) into an error event for this input only, so the stream
      // keeps handling later inputs. Loading is emitted only when the result
      // does not arrive synchronously (input-only nodes, sync loaders, cache
      // hits): a change that finishes at once was never pending.
      return loadingUnlessSync(
        defer(() => {
          const key = toCacheKey(cacheKey(input));
          if (key !== null) {
            // a lookup, not a truthiness check: falsy results are cached too
            const cached = cache.lookup(key);
            if (cached.hit) return of(cached.value);
          }

          return from(makeObservableInput(input)).pipe(
            tap({
              next: (result) => {
                if (key !== null) cache.set(key, result);
              },
            }),
          );
        }).pipe(catchResponseError()),
      );
    }),
    catchResponseError(), // the source can throw errors too
    tap((raw) => {
      if (log) log(serializeResponse(raw), name, 0);
    }),
  );

  // While the stream has no subscribers its `active` branch below does not run,
  // so a logout would leave the previous user's results in the cache. Watch
  // `active` in that time and drop the cache on the first `false`; the watch
  // ends then, or when a subscriber returns and the branch takes over.
  let idleWatch: Subscription | undefined;
  const stopIdleWatch = () => {
    idleWatch?.unsubscribe();
    idleWatch = undefined;
  };
  // The watch holds the cache weakly: a stream that nobody keeps any more is
  // collected with its cache, and its watch ends, instead of staying alive
  // through `active$` until the next logout.
  const cacheOwner = { reset: resetCache };
  const startIdleWatch = (active$: Observable<boolean>) => {
    stopIdleWatch();
    if (!hasResultCache) return;
    idleWatch = onFirstInactiveWeak(active$, cacheOwner, resetOwnedCache);
  };

  const raw = active
    ? separateSessions(active).pipe(
        switchMap((a) =>
          a
            ? valueOrError$
            : // Drop cached results when the stream goes inactive (logout): they
              // may belong to the previous user. Done here, after switchMap has
              // unsubscribed the active branch, so replacing the cache does not
              // trigger a reload.
              defer(() => {
                resetCache();
                onInactive?.();
                return of(inactiveEvent());
              }),
        ),
        tap({
          subscribe: stopIdleWatch,
          unsubscribe: () => startIdleWatch(separateSessions(active)),
        }),
      )
    : valueOrError$;
  const internalMeta = [{ errorSubscriptions: 0, refCount }];

  // `where` still set here means nothing on the way to this root matched, and
  // a path left over goes deeper than the graph; `onlyFailed` is ignored by a
  // root (its combined parent already checked)
  const reload = (options?: ReloadOptions) => {
    if (!options?.where && !options?.path?.length) resetCache();
  };

  return { raw, name, meta, internalMeta, log, reload, refCount };
};

import {
  InteropObservable,
  MonoTypeOperatorFunction,
  Observable,
  ObservableInput,
  ObservedValueOf,
  Observer,
  OperatorFunction,
  Unsubscribable,
} from "rxjs";
import {
  errorSymbol,
  inactiveSymbol,
  loadingSymbol,
  metaSymbol,
} from "./response-container";

export type ResponseLoading = {
  state: typeof loadingSymbol;
};

export type ResponseInactive = {
  state: typeof inactiveSymbol;
};

export type ResponseError<E = unknown> = {
  state: typeof errorSymbol;
  error: E;
};

export type ResponseWithStatus<T, E = unknown> =
  ResponseInactive | ResponseLoading | ResponseError<E> | T;

/**
 * Serializable ResponseContainer for logs and network transfer.
 *
 * Unlike {@link ResponseWithStatus}, every variant is a plain object
 * (success is `{ value }`), so the shape is safe for `JSON.stringify`.
 */
export type ResponseDto<T, E = unknown> =
  { value: T } | { pending: true } | { inactive: true } | { error: E };

export type LogFnWithInput<Input, Response, Error = unknown> = (
  value: { input: Input } | ResponseDto<Response, Error>,
  name: string,
  index: number,
) => void;

export type LogFn<Response, Error> = (
  value: ResponseDto<Response, Error>,
  name: string,
  index: number,
) => void;

export type MetaInfo = { errorSubscriptions: number; refCount: boolean };

export type TmapOperator = <T, O extends ObservableInput<any>>(
  project: (value: T, index: number) => O,
) => OperatorFunction<T, ObservedValueOf<O>>;

export type CommonParams<Input, Response, Meta> = {
  /**
   * Option to temporary shut down observable.
   * While `false` (inactive) statefule observable will keep all subscriptions alive, but wan't emit any events on them
   * Use it temporarily disable dataflow in case if user logged out, auth token expired and waiting for renewal, or sometging else.
   */
  active?: Observable<boolean>;

  /**
   * Maximum number of entries to keep in the internal cache. Defaults to the
   * value supplied by the factory (42 in the implementation).
   */
  cacheSize?: number;

  /**
   * Operator used to map input -> response observable. Defaults to `switchMap`.
   * Accepts a project function that returns an ObservableInput and converts it
   * into an operator function compatible with RxJS pipe.
   */
  mapOperator?: TmapOperator;

  /**
   * An optional name for the stateful observable, used for debugging purposes.
   */
  name?: string;

  /**
   * An optional carrier of meta info.
   */
  meta?: Meta;

  /**
   * Optional logging hooks called for each value.
   */
  log?: LogFnWithInput<Input, Response>;

  /**
   * Optional refCount.
   * Default: true
   */
  refCount?: boolean;
};

/**
 * Parameters when an `input` observable is provided.
 *
 * @template Input - type of values produced by the input observable
 * @template Response - type produced by the loader or passed through when no loader is used
 */
export type ParamsWithInput<Input, Response, Meta> = CommonParams<
  Input,
  Response,
  Meta
> & {
  /**
   * Source observable that drives requests/values.
   * When provided, every emission from this observable will be processed
   * by the loader (if present) or passed through as the response.
   */
  input: Observable<Input>;

  /**
   * Optional function that returns a cache key for a given input value.
   * The returned array is encoded as JSON to form a string key, so types and
   * part boundaries are kept apart (`1` vs `"1"`) and objects are keyed by
   * content. Parts must be JSON-serializable. An empty array skips caching
   * for that input.
   */
  cacheKey?: (i: Input) => any[];

  /**
   * Optional loader that maps an input value to an ObservableInput of Response.
   * If omitted the input value itself is used as the response value.
   */
  loader?: (input: Input) => ObservableInput<Response>;
};

/**
 * Parameters when a `loader` function is required but `input` is optional.
 *
 * This variant allows creating a stateful observable that starts from a
 * constant trigger (when `input` is not provided) but still requires a
 * `loader` to produce responses from an input value.
 */
export type ParamsWithLoader<Input, Response, Meta> = CommonParams<
  Input,
  Response,
  Meta
> & {
  /**
   * Optional source observable. If omitted the implementation will use a
   * single default trigger (e.g. `of(true as Input)`) so the loader is still
   * invoked when the stateful observable is subscribed/reloaded.
   */
  input?: Observable<Input>;

  /**
   * Optional function that returns a cache key for a given input value.
   * The returned array is encoded as JSON to form a string key, so types and
   * part boundaries are kept apart (`1` vs `"1"`) and objects are keyed by
   * content. Parts must be JSON-serializable. An empty array skips caching
   * for that input.
   */
  cacheKey?: (i: Input) => any[];

  /**
   * Loader function which must be provided for this parameter shape. It maps
   * an input to an ObservableInput of Response. The result will be consumed
   * and cached according to the cache settings.
   */
  loader: (input: Input) => ObservableInput<Response>;
};

export type OnlyInput<Input> = Observable<Input>;
export type OnlyLoader<Response> = () => ObservableInput<Response>;

export type StatefulObservableParams<Input, Response, Meta> =
  | OnlyInput<Input>
  | OnlyLoader<Response>
  | ParamsWithInput<Input, Response, Meta>
  | ParamsWithLoader<Input, Response, Meta>;

/**
 * The minimal "raw" shape returned by the factory that backs the higher-level
 * `StatefulObservable` API.
 *
 * - `raw$` emits the full response union: a loading sentinel, an error value
 *   (`ResponseError<Error>`) or the successful payload of type `T`.
 * - `reload()` triggers re-evaluation of the underlying source/loader (for
 *   example to force a network refetch). Implementations typically push a
 *   value into an internal subject to cause the loader to run again.
 *
 * @template T - successful result type emitted by the stream
 * @template Error - error payload type used for `ResponseError<Error>` emissions
 */
/**
 * What a `reload({ where })` predicate sees of a node: its public name and meta.
 * `meta` is `unknown` because sources in one graph carry different meta types;
 * narrow it with a type guard.
 */
export type ReloadTarget = { readonly name: string; readonly meta: unknown };

/**
 * Options of `reload()`.
 *
 * - `onlyFailed`: reload only what is currently failed. A
 *   `combineStatefulObservables` node reloads just its failed sources,
 *   recursively; with no failed source nothing is refetched. When the node has
 *   no information about its sources (not subscribed, refCount reset) it falls
 *   back to all sources. A plain `statefulObservable` root ignores it and
 *   reloads.
 * - `where`: reload only the part of the graph behind this handle that
 *   matches. Every node on the way from the handle to the roots is checked
 *   against its own `name` and `meta`; a match reloads that node's whole
 *   subtree, and when nothing on the way to a root matches, that root is not
 *   reloaded. The search is limited to the graph behind this handle.
 *
 * - `path`: source positions to follow from this handle, e.g. `[0, 1]` is
 *   source 0 of this combined node, then source 1 of that one. Only
 *   combinations count as hops; pipes and `.with()` nodes are passed through.
 *   The positions are the same as in the nested `error$` tuple. An empty path
 *   means this node; an index out of range, or a path that goes deeper than
 *   the graph, reloads nothing.
 *
 * All compose. `path` is followed first; `onlyFailed` and `where` then apply
 * inside the subtree it reaches. `statefulConnection` reload stays a no-op.
 */
export type ReloadOptions = {
  readonly onlyFailed?: boolean;
  readonly where?: (node: ReloadTarget) => boolean;
  readonly path?: readonly number[];
};

export type StatefulObservableRaw<T = unknown, Error = unknown> = {
  /**
   * Observable that emits {@link ResponseWithStatus} values (loading|error|success).
   *
   * @remarks you should usually prefer `value$` / `error$` / `pending$` streams
   * */
  readonly raw$: Observable<ResponseWithStatus<T, Error>>;

  /**
   * Trigger to manually refresh/reload the current input.
   *
   * @remarks useful for error recovery or force re-evaluation of the loader (and following operators in `pipeValue`) without changing the input.
   *
   * @param options - `onlyFailed` and `where`, see {@link ReloadOptions}.
   *   Without options, everything behind this handle is reloaded.
   * */
  readonly reload: (options?: ReloadOptions) => void;
};

/**
 * Convenience typed streams derived from the `raw$` stream.
 *
 * - `value$` emits only successful payloads of type `T`.
 * - `error$` emits either `false` (when there is no error) or the error payload
 *   of type `Error` extracted from an error response.
 * - `pending$` emits booleans indicating whether the loader is currently in a
 *   loading state.
 *
 * These streams are intended for direct consumption in views or business logic
 * so subscribers don't need to perform repetitive filtering/mapping of the
 * `raw$` union type.
 *
 * @template T - successful result type
 * @template Error - error payload type
 */
export type StatefulObservableStreams<T = unknown, Error = unknown> = {
  /**
   * Successful values only (filters out loading/error sentinels).
   *
   * @ignore statufulObservable have own subscribe and implements InteropObservable
   * in most cases you should use statufulObservable itself, ignoring value$ stream
   *
   * Template (async pipe):
   * ```html
   * @if (stream.value$ | async as data) {
   *   <app-data [data]="data"></app-data>
   * }
   * ```
   */
  readonly value$: Observable<T>;

  /**
   * Error payloads or `false` when there is no error.
   *
   * Template (async pipe):
   * ```html
   * @if (stream.error$ | async as error) {
   *   <app-error [error]="error"></app-error>
   * } @else {
   *   @if (stream.value$ | async as data) {
   *     <app-data [data]="data"></app-data>
   *   }
   * }
   */
  readonly error$: Observable<false | Error>;

  /**
   * Boolean loading indicator — `true` while a loader is in-flight.
   *
   * Template (async pipe):
   * ```html
   * <div [class.loading]="stream.pending$ | async">...</div>
   * ```
   */
  readonly pending$: Observable<boolean>;
};

export type ObserverWithPending<T = unknown> = Partial<Observer<T>> & {
  /**
   * Called when the stream becomes inactive (`active: false`) or active again.
   */
  active?: (active: boolean) => void;

  /**
   * A callback function that gets called by the producer during the subscription when
   * the stream's pending state changes.
   */
  pending?: (pending: boolean) => void;
};

export type StatefulObservableSubsribable<T = unknown> = {
  subscribe(
    observer: Partial<ObserverWithPending<T>> | ((value: T) => void),
  ): Unsubscribable;
};

export type StatefulObservableUtils<
  T = unknown,
  Error = unknown,
  Meta = undefined,
> = {
  /**
   * Apply a sequence of MonoType operators to the underlying `raw` stream.
   *
   * Use `pipe(...)` when you need to operate on the full ResponseWithStatus
   * union (loading / error / value). The operators run as one pipeline per
   * node, so stateful operators (`scan`, `distinctUntilChanged`) work; an
   * error thrown inside becomes an error event and later events are still
   * processed; `inactive` resets the pipeline. Operators that hold context
   * decide the node's lifetime: after the last subscriber leaves, the node
   * stays connected for as long as they hold on (`shareReplay(1)` keeps it,
   * `share` with a reset delay keeps it for that delay).
   *
   * IMPORTANT: this method only accepts operators that are "mono-type" for
   * `ResponseWithStatus<T>` (i.e. `MonoTypeOperatorFunction<ResponseWithStatus<T>>`).
   * That means the operator must not change the outer response shape. If you
   * need to transform the successful `T` payload, prefer `pipeValue(...)`.
   *
   * @returns A new `StatefulObservable` that reflects the applied operators.
   */
  pipe(): StatefulObservable<NoInfer<T>, Error, Meta>;
  pipe(
    ...operations: MonoTypeOperatorFunction<NoInfer<T>>[]
  ): StatefulObservable<NoInfer<T>, Error, Meta>;

  /**
   * Operate on successful values only — behaves like `Observable.prototype.pipe`
   * for the `value$` stream.
   *
   * The provided operators receive the successful payload `T` (not the
   * ResponseWithStatus wrapper) and should return transformed values. Errors
   * and loading sentinels are preserved and merged back into the resulting
   * `raw` stream so consumers continue to receive the correct state.
   *
   * Use `pipeValue(...)` for data transformations (mapping, filtering, async
   * mapping of the payload) while keeping the stateful semantics intact.
   */
  pipeValue(): StatefulObservable<T, Error, Meta>;
  // omit error type because stream can fail with another error
  pipeValue<A>(op1: OperatorFunction<T, A>): StatefulObservable<A, Error, Meta>;
  pipeValue<A, B>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
  ): StatefulObservable<B, Error, Meta>;
  pipeValue<A, B, C>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
  ): StatefulObservable<C, Error, Meta>;
  pipeValue<A, B, C, D>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
  ): StatefulObservable<D, Error, Meta>;
  pipeValue<A, B, C, D, E>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
  ): StatefulObservable<E, Error, Meta>;
  pipeValue<A, B, C, D, E, F>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
  ): StatefulObservable<F, Error, Meta>;
  pipeValue<A, B, C, D, E, F, G>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
  ): StatefulObservable<G, Error, Meta>;
  pipeValue<A, B, C, D, E, F, G, H>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
  ): StatefulObservable<H, Error, Meta>;
  pipeValue<A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
  ): StatefulObservable<I, Error, Meta>;
  pipeValue<A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
    ...operations: OperatorFunction<any, any>[]
  ): StatefulObservable<unknown, Error, Meta>;

  /**
   * Transform error payloads emitted by the `error$` stream.
   *
   * The operators passed to `pipeError(...)` operate on the error payload
   * (type `Error`) and must return a new error payload. The resulting value
   * will be re-wrapped into the error sentinel `{ state: errorSymbol, error }`.
   *
   * Important: operators supplied here MUST NOT throw. Throwing inside an
   * error-mapper may produce a different error shape or will be converted to
   * a ResponseError by the internal `catchResponseError` wrapper — prefer
   * returning a mapped value instead of throwing.
   *
   * Tip: when mapping to different error shapes prefer using small
   * type-guard-based mapper functions so the compiler can narrow the error
   * type reliably. For example, use helpers like `isNotFound(err)` or
   * `isValidationError(err)` inside your operator to choose the mapped value
   * and preserve strong typing across `pipeError` chains.
   */
  pipeError(): StatefulObservable<T, Error, Meta>;
  pipeError<A>(op1: OperatorFunction<Error, A>): StatefulObservable<T, A, Meta>;
  pipeError<A, B>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
  ): StatefulObservable<T, B, Meta>;
  pipeError<A, B, C>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
  ): StatefulObservable<T, C, Meta>;
  pipeError<A, B, C, D>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
  ): StatefulObservable<T, D, Meta>;
  pipeError<A, B, C, D, E>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
  ): StatefulObservable<T, E, Meta>;
  pipeError<A, B, C, D, E, F>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
  ): StatefulObservable<T, F, Meta>;
  pipeError<A, B, C, D, E, F, G>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
  ): StatefulObservable<T, G, Meta>;
  pipeError<A, B, C, D, E, F, G, H>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
  ): StatefulObservable<T, H, Meta>;
  pipeError<A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
  ): StatefulObservable<T, I, Meta>;
  pipeError<A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
    ...operations: OperatorFunction<any, any>[]
  ): StatefulObservable<T, unknown, Meta>;

  /**
   * Returns a new `StatefulObservable` with the same stream and behavior but
   * a different debug name and/or metadata.
   */
  with<Meta>(options: {
    name?: string;
    meta?: Meta;
  }): StatefulObservable<T, Error, Meta>;
};

export type StatefulObservableInfo<T> = {
  /**
   * A name for the stateful observable, useful for debugging.
   */
  readonly name: string;
  /**
   * An index number of node that can be used to identify the order of creation
   * among multiple stateful observables.
   */
  readonly index: number;
  /**
   * Additional information
   */
  readonly meta: T;
  /**
   * Internal metadata
   */
  readonly [metaSymbol]?: unknown;
};

export type MimicObservable<T> = Pick<
  InstanceType<typeof Observable<T>>,
  "forEach"
>;

/**
 * Stateful observable that combines raw response streaming, derived convenience
 * streams, subscription support, and helper methods.
 *
 * @template T - Successful payload type emitted by the observable.
 * @template Error - Error payload type used for error-state emissions.
 * @template Meta - Optional metadata attached to the observable instance.
 */
export type StatefulObservable<
  T = unknown,
  Error = unknown,
  Meta = undefined,
> = StatefulObservableRaw<T, Error> &
  StatefulObservableStreams<T, Error> &
  MimicObservable<T> & // order matters, StatefulObservableUtils should override signature of pipe
  StatefulObservableUtils<T, Error, Meta> &
  StatefulObservableSubsribable<T> &
  StatefulObservableInfo<Meta> &
  InteropObservable<T>;

export type PipeRawOperator = {
  <Result, Error>(
    ...operations: MonoTypeOperatorFunction<ResponseWithStatus<Result, Error>>[]
  ): MonoTypeOperatorFunction<ResponseWithStatus<Result, Error>>;
};

export type PipeValueOperator = {
  <T, Error>(): OperatorFunction<
    ResponseWithStatus<T, Error>,
    ResponseWithStatus<T, Error>
  >;
  <T, A>(
    op1: OperatorFunction<T, A>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<A>>;
  <T, A, B>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<B>>;
  <T, A, B, C>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<C>>;
  <T, A, B, C, D>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<D>>;
  <T, A, B, C, D, E>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<E>>;
  <T, A, B, C, D, E, F>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<F>>;
  <T, A, B, C, D, E, F, G>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<G>>;
  <T, A, B, C, D, E, F, G, H>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<H>>;
  <T, A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<I>>;
  <T, A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<T, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
    ...operations: OperatorFunction<any, any>[]
  ): OperatorFunction<ResponseWithStatus<T>, ResponseWithStatus<unknown>>;
};

export type PipeErrorOperator = {
  <T, Error>(): OperatorFunction<
    ResponseWithStatus<T, Error>,
    ResponseWithStatus<T, Error>
  >;
  <T, Error, A>(
    op1: OperatorFunction<Error, A>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, A>>;
  <T, Error, A, B>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, B>>;
  <T, Error, A, B, C>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, C>>;
  <T, Error, A, B, C, D>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, D>>;
  <T, Error, A, B, C, D, E>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, E>>;
  <T, Error, A, B, C, D, E, F>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, F>>;
  <T, Error, A, B, C, D, E, F, G>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, G>>;
  <T, Error, A, B, C, D, E, F, G, H>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, H>>;
  <T, Error, A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
  ): OperatorFunction<ResponseWithStatus<T, Error>, ResponseWithStatus<T, I>>;
  <T, Error, A, B, C, D, E, F, G, H, I>(
    op1: OperatorFunction<Error, A>,
    op2: OperatorFunction<A, B>,
    op3: OperatorFunction<B, C>,
    op4: OperatorFunction<C, D>,
    op5: OperatorFunction<D, E>,
    op6: OperatorFunction<E, F>,
    op7: OperatorFunction<F, G>,
    op8: OperatorFunction<G, H>,
    op9: OperatorFunction<H, I>,
    ...operations: OperatorFunction<any, any>[]
  ): OperatorFunction<
    ResponseWithStatus<T, Error>,
    ResponseWithStatus<T, unknown>
  >;
};

/**
 * Computes the value of `project` from the response and the value of the
 * input it was loaded for.
 */
export type ProjectCombine<Item, Response, Result> = (
  response: Response,
  item: Item,
) => Result;

/**
 * Computes the value of `projectMany` from the responses of a list, in list
 * order, and the items of the list they were loaded for.
 */
export type ProjectManyCombine<Item, Response, Result> = (
  responses: Response[],
  items: readonly Item[],
) => Result;

/**
 * What `statefulObservableFactory` and `statefulObservableBatchFactory` return.
 */
export type StatefulObservableFactory<Input, Response> = {
  /**
   * Create or retrieve a cached StatefulObservable for the given input.
   * @param input
   */
  get(input: Input): StatefulObservable<Response>;
  /**
   * Project an input stream onto the entries of `get`. Every value the input
   * emits is keyed with `cacheKey` and resolved to the same stream
   * `get(value)` returns, so streams made with `project` and streams made with
   * `get` share one entry per key: one request, one state, and a `reload()` on
   * any of them reloads all of them.
   *
   * The returned stream follows its input and switches entries when the key
   * changes, so two projections are not the same instance (unlike `get`); they
   * share the entry behind them. The entry is kept according to `refCount` and
   * `cacheSize`, as for `get`: a key that has loaded is served again without a
   * request, and a key left while still loading is cancelled and loaded again.
   *
   * `reload()` on the returned stream reloads the entry it currently shows.
   *
   * Options (all optional; `key` is required when the values are not inputs):
   * - `key` selects the input of a value, so a stream of records can be
   *   projected by one of their fields. Values are compared by their keys.
   * - `combine(response, value)` computes the value from the response and the
   *   value it was loaded for, so data that is not part of the key never meets
   *   the response of another key. A value with the same key as the current
   *   one does not load anything: `combine` runs again with the new value and
   *   the current response. Without `combine` the value is the response. A
   *   throw in `combine` becomes an error event.
   *
   * A value with the same key as the current one is not shown again.
   * @param input
   * @param options
   */
  project(
    input: Observable<Input>,
    options?: {
      readonly key?: (item: Input) => Input;
      readonly combine?: undefined;
    },
  ): StatefulObservable<Response>;
  project<Item>(
    input: Observable<Item>,
    options: {
      readonly key: (item: Item) => Input;
      readonly combine?: undefined;
    },
  ): StatefulObservable<Response>;
  project<Result>(
    input: Observable<Input>,
    options: {
      readonly key?: (item: Input) => Input;
      readonly combine: ProjectCombine<Input, Response, Result>;
    },
  ): StatefulObservable<Result>;
  project<Item, Result>(
    input: Observable<Item>,
    options: {
      readonly key: (item: Item) => Input;
      readonly combine: ProjectCombine<Item, Response, Result>;
    },
  ): StatefulObservable<Result>;
  /**
   * Project a stream of input lists onto the entries of `get`. For every list
   * the input emits, each item is resolved to `get(item)` and the entries are
   * combined as with `combineStatefulObservables`: the value is the list of
   * their values in input order (duplicates included), the stream is pending
   * while any entry loads, and an error is a list of `error | false`, one per
   * item. An empty list emits `[]` at once.
   *
   * When the list changes, the new entries are subscribed before the previous
   * ones are released, so an item that stays in the list keeps its load in
   * flight (no second request, and with the batch factory no second batch). An
   * item that left the list is released as for `get`. A list with the same keys
   * in the same order as the current one is skipped. The factory's
   * `mapOperator` is not used here.
   *
   * `reload(options)` reloads the current combination: `onlyFailed` reloads
   * the failed items, `path: [i]` the item at position `i`.
   *
   * Options (all optional; `key` is required when the items are not inputs):
   * - `key` selects the input of an item, so a list of records
   *   (`{ sku, qty }`) can be projected by one of their fields. Items are
   *   compared by their keys.
   * - `combine(responses, items)` computes the value from the responses and
   *   the list they were loaded for, so data that is not part of the key
   *   (`qty`) never meets responses of another list. A list with the same
   *   keys but other items does not load anything: `combine` runs again with
   *   the new items and the current responses. Without `combine` the value is
   *   the responses. A throw in `combine` becomes an error event.
   * @param input
   * @param options
   */
  projectMany(
    input: Observable<readonly Input[]>,
    options?: {
      readonly key?: (item: Input) => Input;
      readonly combine?: undefined;
    },
  ): StatefulObservable<Response[]>;
  projectMany<Item>(
    input: Observable<readonly Item[]>,
    options: {
      readonly key: (item: Item) => Input;
      readonly combine?: undefined;
    },
  ): StatefulObservable<Response[]>;
  projectMany<Result>(
    input: Observable<readonly Input[]>,
    options: {
      readonly key?: (item: Input) => Input;
      readonly combine: ProjectManyCombine<Input, Response, Result>;
    },
  ): StatefulObservable<Result>;
  projectMany<Item, Result>(
    input: Observable<readonly Item[]>,
    options: {
      readonly key: (item: Item) => Input;
      readonly combine: ProjectManyCombine<Item, Response, Result>;
    },
  ): StatefulObservable<Result>;
  /**
   * Reset the cache. If `force` is true, all cached entries will be reset and
   * streams made with `get` or `project` complete. If `force` is false, only
   * entries with no active subscribers will be reset.
   * @param force
   */
  reset(force: boolean): void;
  /**
   * Reload all cached StatefulObservables by invoking their loader functions again.
   * Streams made with `project` show these entries, so they reload with them.
   */
  reload(): void;
};

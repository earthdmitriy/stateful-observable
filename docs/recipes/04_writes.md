# Writes and live data

[Baseline](./01_baseline.md) · [Robustness](./02_robustness.md) · [Request optimization](./03_request_optimization.md) · **Writes and live data** · [Connection and DTO](./05_connection_and_dto.md)

Saving, refreshing what a write changed, and polling. The graph has no write path: a write is a request of its own, and what it changed is reloaded. The samples use Angular for context (`inject`, services, templates); the library itself only depends on RxJS.

## Putting UPDATE result into stream

```typescript
protected readonly action$ = new BehaviorSubject<
  { type: "fetch" } | { type: "update"; payload: UserSettings }
>({ type: "fetch" });

protected readonly stream = statefulObservable({
  input: this.action$,
  loader: (action) => {
    switch (action.type) {
      case "fetch":
        return this.apiService.fetchSettings();
      case "update":
        return this.apiService.updateSettings(action.payload);
    }
  },
  // the default switchMap would cancel an in-flight update when the next action arrives
  mapOperator: concatMap,
});

protected submit() {
  this.action$.next({ type: "update", payload: this.form.value });
}
```

A save shows the same pending state as a fetch, and the response of the update replaces the value. If you also use `cacheKey`, give update actions a key that cannot hit the cache (or return `[]` for them), otherwise a repeated update is served from the cache.

## Refreshing what a write changed

A write is a stateful stream of its own, and on success it reloads exactly the entries it changed; every view of those entries refreshes, wherever it is.

```typescript
private readonly calls$ = new Subject<{ orderId: string; lines: Line[]; before: string[] }>();
private readonly ordersOf = inject(ORDERS_BY_CUSTOMER);
private readonly stockOf = inject(STOCK_BY_SKU);

protected readonly save = statefulObservable({
  input: this.calls$,
  loader: ({ orderId, lines, before }) =>
    this.api.updateOrder(orderId, lines).pipe(
      tap((saved) => {
        this.ordersOf.get(saved.customerId).reload();
        // a dropped line frees its stock too: the skus before and after the change
        new Set([...before, ...saved.lines.map((line) => line.sku)]).forEach((sku) =>
          this.stockOf.get(sku).reload(),
        );
      }),
    ),
  mapOperator: exhaustMap, // a second click while saving is ignored
  active: inject(LOGGED_IN), // an answer after logout is dropped
  refCount: false, // the write finishes even if its panel closes
});
```

The reloads are in the loader, so they run with the request, not only while something subscribes to a derived node; the save button reads `save.pending$` and `save.error$`. Name the affected keys in the write, and no more: reloading a whole factory refreshes views the write did not change. A reload of an entry nobody shows now is cheap: it is fetched again when shown.

## Polling the shown entry

Poll from the component that shows the entry, not inside the loader: a timer in the loader keeps polling every key the factory still holds, while a timer in the component stops with it and follows its key.

```typescript
export class ActivitySectionComponent {
  public readonly customerId = input.required<number>();
  private readonly activityOf = inject(ACTIVITY_BY_CUSTOMER);
  protected readonly activity = this.activityOf.project(toObservable(this.customerId));

  constructor() {
    toObservable(this.customerId)
      .pipe(
        switchMap((id) => timer(20_000, 20_000).pipe(map(() => id))),
        takeUntilDestroyed(),
      )
      .subscribe((id) => this.activityOf.get(id).reload());
  }
}
```

To keep the list on screen when a poll fails, decide it in the template: pass the error to the container only while there is no list to show. If the factory's loader tags each result with its key (`map((entries) => ({ customerId: id, entries }))`), the template can also tell a failed first load of the next key from a failed poll of the shown one:

```html
@let shown = activity.value$ | async;
@let list = shown && shown.customerId === customerId() ? shown.entries : null;
<app-stateful-container
  [pending]="activity.pending$ | async"
  [error]="list ? null : (activity.error$ | async)"
  (reload)="activity.reload()"
>
  <app-activity-list [entries]="list" />
</app-stateful-container>
```

import { firstValueFrom, map, throwError } from "rxjs";
import { combineStatefulObservables } from "../src/combineStatefulObservables";
import { statefulObservable } from "../src/statefulObservable";
import type { StatefulObservable } from "../src/types";

const failing = <E>(error: E) =>
  statefulObservable({ loader: () => throwError(() => error) }).pipeError(
    map((): E => error),
  );

describe("pipeError operators receive the error, not the value", () => {
  it("types the first of one operator as the error", () => {
    const source = failing("boom").pipeValue(map(() => 1));
    const mapped = source.pipeError(
      map((error) => {
        expectTypeOf(error).toEqualTypeOf<string>();
        return error.length;
      }),
    );
    expectTypeOf(mapped).toEqualTypeOf<
      StatefulObservable<number, number, undefined>
    >();
  });

  it("types the first of several operators as the error", () => {
    const source = failing("boom").pipeValue(map(() => 1));
    const mapped = source.pipeError(
      map((error) => {
        expectTypeOf(error).toEqualTypeOf<string>();
        return error.length;
      }),
      map((length) => length > 0),
    );
    expectTypeOf(mapped).toEqualTypeOf<
      StatefulObservable<number, boolean, undefined>
    >();
  });

  it("rejects an operator typed over the value", () => {
    const source = failing("boom").pipeValue(map(() => 1));
    // @ts-expect-error the operator receives a string error, not the number value
    source.pipeError(map((value: number) => value), map((value) => value));
  });

  it("types the error of a combination as its per-source tuple", async () => {
    const combined = combineStatefulObservables(
      [failing("profile failed"), failing(404)],
      ([profile, stats]) => [profile, stats],
    );
    const named = combined.pipeError(
      map(([profile, stats]) => {
        expectTypeOf(profile).toEqualTypeOf<false | string>();
        expectTypeOf(stats).toEqualTypeOf<false | number>();
        return profile !== false ? "profile" : "stats";
      }),
      map((which) => `${which} failed`),
    );

    expect(await firstValueFrom(named.error$)).toBe("profile failed");
  });
});

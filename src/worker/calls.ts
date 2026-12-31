import { CurrentApiKey } from "api-key-auth"
import { Clock, Context, Effect } from "effect"
import { LakeClient, type NewEvent } from "lake-client"
import { ProxyError } from "../../client/api.ts"

// Runs work after the response is sent, without delaying or failing it: the request's ctx.waitUntil on the Worker.
export class Background extends Context.Service<
  Background,
  { readonly run: (effect: Effect.Effect<void>) => Effect.Effect<void> }
>()("proxy/worker/calls/Background") {}

// An upstream's failure, or its credentials missing from the Worker's env, as the proxy's error.
export const toProxyError = (error: { readonly message: string }) => new ProxyError({ message: error.message })

// Who called what, never what they sent.
export const logCall = (endpoint: string) =>
  CurrentApiKey.pipe(Effect.flatMap((key) => Effect.logInfo(`${endpoint} by ${key.name} (${key.id})`)))

export interface ProxyEvent {
  readonly type: string
  // The calling key's name.
  readonly subject: string
  readonly data: NewEvent["data"]
}

// The event in Lake. Lake failing is only logged, by its tag: its message could quote the event's data.
export const recordInLake = Effect.fn("calls.recordInLake")(function* recordInLake(
  lake: LakeClient["Service"],
  event: ProxyEvent,
): Effect.fn.Return<void> {
  const now = yield* Clock.currentTimeMillis
  yield* lake.record({ source: "proxy", occurred_at: now, ...event }).pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`${event.type} by ${event.subject}: not recorded in Lake, ${error._tag}`),
    ),
  )
})

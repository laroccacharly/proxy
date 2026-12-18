import { CurrentApiKey } from "api-key-auth"
import { Config, Context, Effect } from "effect"
import { LakeClient, type NewEvent } from "lake-client"
import { ProxyError } from "../../client/api.ts"

// Runs work after the response is sent, without delaying or failing it: the request's ctx.waitUntil on the Worker.
export class Background extends Context.Service<Background, { readonly run: (effect: Effect.Effect<void>) => Effect.Effect<void> }>()("proxy/Background") {}

// An upstream's failure, or its credentials missing from the Worker's env, as the proxy's error.
export const toProxyError = (error: { readonly message: string }) => new ProxyError({ message: error.message })

// Who called what, never what they sent.
export const logCall = (endpoint: string) => Effect.flatMap(Effect.service(CurrentApiKey), (key) => Effect.logInfo(`${endpoint} by ${key.name} (${key.id})`))

export interface ProxyEvent {
  readonly type: string
  // The calling key's name.
  readonly subject: string
  readonly data: NewEvent["data"]
}

// The event in Lake, with LAKE_URL and PROXY_LAKE_API_KEY. Lake failing, or missing from the Config, is only logged, by its
// tag: its message could quote the event's data.
export const recordInLake = (event: ProxyEvent) =>
  Effect.gen(function* recordInLake() {
    const url = yield* Config.String("LAKE_URL")
    const apiKey = yield* Config.Redacted("PROXY_LAKE_API_KEY")
    yield* LakeClient.use((lake) => lake.record({ source: "proxy", occurred_at: Date.now(), ...event })).pipe(Effect.provide(LakeClient.layer({ url, apiKey })))
  }).pipe(Effect.catch((error) => Effect.logWarning(`${event.type} by ${event.subject}: not recorded in Lake, ${error._tag}`)))

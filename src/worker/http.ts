import { ApiKeyAuth, CurrentApiKey } from "api-key-auth"
import { Cmail, type CmailError } from "cmail-client"
import { Config, Effect, Layer, String } from "effect"
import { SecureRandom } from "effect/crypto"
import { FetchHttpClient, HttpServerError, type HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import * as Credentials from "effect-lib/credentials"
import * as OpenAIImage from "effect-lib/openai-image"
import * as Push from "effect-lib/push"
import { LakeClient, make as makeLakeClient } from "lake-client"
import { BackupsRateLimitGuard, ProxyApi, RateLimited, RateLimitGuard } from "../../client/api.ts"
import { backupsHandlers } from "./backups.ts"
import { Background, logCall, recordInLake, toProxyError } from "./calls.ts"

export { Background } from "./calls.ts"

// Refuses the call when `isWithinRateLimit` is false, before it reaches the handler.
const refuseOverLimit = (isWithinRateLimit: Effect.Effect<boolean>, limit: string) =>
  Effect.fnUntraced(function* refuseOverLimit<A, E, R>(httpEffect: Effect.Effect<A, E, R>) {
    if (!(yield* isWithinRateLimit)) {
      return yield* new RateLimited({ message: `over the proxy's ${limit} rate limit, retry in a minute` })
    }
    return yield* httpEffect
  })

// The limit the upstream apis share.
export const rateLimitGuard = (isWithinRateLimit: Effect.Effect<boolean>) =>
  Layer.succeed(RateLimitGuard, RateLimitGuard.of(refuseOverLimit(isWithinRateLimit, "upstream")))

// The backups' own limit.
export const backupsRateLimitGuard = (isWithinRateLimit: Effect.Effect<boolean>) =>
  Layer.succeed(BackupsRateLimitGuard, BackupsRateLimitGuard.of(refuseOverLimit(isWithinRateLimit, "backups")))

// The admin routes, the Bearer middleware and its scopes; keys look like pxy_<43 characters>.
const apiKeyAuth = ApiKeyAuth.layer(ProxyApi, {
  adminKey: Config.Redacted("PROXY_ADMIN_API_KEY"),
  prefix: "pxy_",
  scopes: ["push", "images", "backups"],
})

const healthHandlers = HttpApiBuilder.group(ProxyApi, "health", (handlers) =>
  Config.String("DEPLOY_VERSION").pipe(
    Effect.map((version) => handlers.handle("check", () => Effect.succeed({ status: "ok" as const, version }))),
  ),
)

interface PushPayload {
  readonly message: string
  readonly title?: string
  readonly email?: boolean
}

const pushOptions = (title?: string): Push.NotifyOptions => {
  if (title === undefined) {
    return {}
  }
  return { title }
}

// The push as a push.sent event in Lake.
const recordPushSent = (lake: LakeClient["Service"], keyName: string, payload: PushPayload) =>
  recordInLake(lake, { type: "push.sent", subject: keyName, data: { ...payload } })

const emailTitle = (keyName: string, title?: string): string => {
  if (title !== undefined) {
    const trimmed = String.trim(title)
    if (trimmed !== "") {
      return trimmed
    }
  }
  return `Push notification (${keyName})`
}

const cmailFailureDetail = (error: CmailError) => {
  if (error.status === undefined) {
    return error.reason
  }
  return `${error.reason} (${error.status})`
}

// Best-effort email copy via cmail: failures are only logged so they never affect the push response.
const sendPushEmail = (cmail: Cmail["Service"], keyName: string, payload: PushPayload) =>
  cmail.notify({ title: emailTitle(keyName, payload.title), body: payload.message }).pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`push email by ${keyName}: not sent via cmail, ${cmailFailureDetail(error)}`),
    ),
  )

const pushHandlers = HttpApiBuilder.group(ProxyApi, "push", (handlers) =>
  Effect.gen(function* pushHandlers() {
    const push = yield* Push.Push
    const cmail = yield* Cmail
    const lake = yield* LakeClient
    const background = yield* Background
    return handlers
      .handle("check", () => Effect.service(CurrentApiKey))
      .handle("notify", ({ payload }) =>
        Effect.gen(function* notify() {
          yield* logCall("POST /api/push")
          yield* push.notify(payload.message, pushOptions(payload.title)).pipe(Effect.mapError(toProxyError))
          const key = yield* CurrentApiKey
          yield* background.run(recordPushSent(lake, key.name, payload))
          if (payload.email === true) {
            yield* background.run(sendPushEmail(cmail, key.name, payload))
          }
        }),
      )
  }),
)

const imagesHandlers = HttpApiBuilder.group(ProxyApi, "images", (handlers) =>
  Effect.gen(function* imagesHandlers() {
    const images = yield* OpenAIImage.OpenAIImage
    return handlers.handle("generate", ({ payload }) =>
      logCall("POST /api/images/generate").pipe(
        Effect.andThen(images.generate(payload.prompt, payload.options)),
        Effect.mapError(toProxyError),
      ),
    )
  }),
)

const pushLayer = Layer.effect(
  Push.Push,
  Config.String("PUSH_ORIGIN").pipe(
    Config.withDefault(Push.ORIGIN),
    Effect.flatMap((origin) => Push.make({ origin })),
  ),
)

const openaiLayer = Layer.effect(
  OpenAIImage.OpenAIImage,
  Config.String("OPENAI_ORIGIN").pipe(
    Config.withDefault(OpenAIImage.ORIGIN),
    Effect.flatMap((origin) => OpenAIImage.make({ origin })),
  ),
)

const lakeLayer = Layer.effect(
  LakeClient,
  Effect.gen(function* lakeLayer() {
    const url = yield* Config.String("LAKE_URL")
    const apiKey = yield* Config.Redacted("PROXY_LAKE_API_KEY")
    return yield* makeLakeClient({ url, apiKey })
  }),
)

// The upstreams, with their credentials from the Worker's env only; PUSH_ORIGIN, OPENAI_ORIGIN and CMAIL_ORIGIN
// (or CMAIL_URL) point them elsewhere, as tests do.
const upstreams = Layer.mergeAll(pushLayer, openaiLayer, lakeLayer, Cmail.layer(), SecureRandom.layerWebCrypto).pipe(
  Layer.provide([Credentials.envOnlyLayer, FetchHttpClient.layer]),
)

// ProxyApi's routes; needs the database's SqlClient, both rate limit guards, the Background, the BackupBucket, and PROXY_ADMIN_API_KEY,
// DEPLOY_VERSION, the upstreams' credentials and Lake's in the Config.
export const routes = HttpApiBuilder.layer(ProxyApi).pipe(
  Layer.provide([healthHandlers, pushHandlers, imagesHandlers, backupsHandlers]),
  Layer.provide([apiKeyAuth, upstreams]),
)

// Failures the API doesn't encode itself, such as an unknown route, as responses.
export const respondToFailures = <E, R>(handle: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
  handle.pipe(
    Effect.catchCause((cause) => HttpServerError.causeResponse(cause).pipe(Effect.map(([response]) => response))),
  )

import { ApiKeyAuth, Forbidden, Unauthorized } from "api-key-auth"
import { Config, Context, Effect, Layer, Option, Redacted, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import {
  type BackupSummary,
  EmptySnapshot,
  ImageOptions,
  ProxyApi,
  ProxyError,
  RateLimited,
  type Snapshot,
  SnapshotNotFound,
} from "./api.ts"
import { MAX_SNAPSHOT_BYTES } from "./constants.ts"
import { builtInUrl } from "./url.ts"

export {
  type BackupSummary,
  EmptySnapshot,
  Forbidden,
  ImageOptions,
  MAX_SNAPSHOT_BYTES,
  ProxyError,
  RateLimited,
  type Snapshot,
  SnapshotNotFound,
  Unauthorized,
}

// What the Worker may refuse a call with, beside the upstream's own failure.
export type CallError = ProxyError | RateLimited | Unauthorized | Forbidden

export interface NotifyOptions {
  // Shown above the message; Pushover falls back to the application name.
  readonly title?: string
  // Also send an email copy via cmail (best-effort in the background).
  readonly email?: boolean
}

export class ProxyClient extends Context.Service<
  ProxyClient,
  {
    // Sends a notification to the owner's phone, through the Worker's Pushover credentials.
    readonly notify: (message: string, options?: NotifyOptions) => Effect.Effect<void, CallError>
    // A new PNG from the prompt, generated with the Worker's OpenAI key.
    readonly generateImage: (prompt: string, options?: ImageOptions) => Effect.Effect<Uint8Array, CallError>
    // Keeps `bytes` as a new snapshot of the backup `name`, beside the earlier ones, which stay. Backups are scoped by key name.
    readonly backup: (name: string, bytes: Uint8Array) => Effect.Effect<Snapshot, CallError | EmptySnapshot>
    // The calling key name's backups, with how many snapshots each holds and their total size.
    readonly listBackups: Effect.Effect<ReadonlyArray<BackupSummary>, CallError>
    // The backup's snapshots, newest first.
    readonly listSnapshots: (name: string) => Effect.Effect<ReadonlyArray<Snapshot>, CallError>
    readonly downloadSnapshot: (name: string, id: string) => Effect.Effect<Uint8Array, CallError | SnapshotNotFound>
  }
>()("proxy-client/ProxyClient") {
  // What the options leave out comes from the ConfigProvider (the environment in Bun, the env in a Worker): PROXY_API_KEY,
  // and PROXY_URL, else the URL built into the client.
  static readonly layer = (options?: ProxyClientOptions): Layer.Layer<ProxyClient, ProxyError> =>
    Layer.effect(ProxyClient, make(options)).pipe(Layer.provide(FetchHttpClient.layer))
}

export interface ProxyClientOptions {
  // The Worker's origin, e.g. https://proxy.example.com. Only to override the one the client was built for.
  readonly url?: string
  // A consumer key from `proxy keys create`.
  readonly apiKey?: string | Redacted.Redacted<string>
}

const toProxyError = (error: { readonly message: string }) => new ProxyError({ message: error.message })

const failWithProxyError = (error: { readonly message: string }) => Effect.fail(toProxyError(error))

const noUrl = new ProxyError({
  message: "No proxy URL: this client was built without one; pass `url` or set PROXY_URL",
})

// `url`, else PROXY_URL, else the built-in URL.
const resolveUrl = (url: Option.Option<string>) =>
  Option.match(url, {
    onNone: () =>
      Config.option(Config.String("PROXY_URL")).pipe(
        Effect.mapBoth({ onSuccess: Option.orElse(() => builtInUrl), onFailure: toProxyError }),
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(noUrl), onSome: Effect.succeed })),
      ),
    onSome: Effect.succeed,
  })

// `apiKey`, else PROXY_API_KEY.
const resolveApiKey = (apiKey: Option.Option<string | Redacted.Redacted<string>>) =>
  Option.match(apiKey, {
    onNone: () => Config.Redacted("PROXY_API_KEY").pipe(Effect.mapError(toProxyError)),
    onSome: (explicit) => Effect.succeed(asRedacted(explicit)),
  })

const asRedacted = (apiKey: string | Redacted.Redacted<string>) => {
  if (Redacted.isRedacted(apiKey)) {
    return apiKey
  }
  return Redacted.make(apiKey)
}

const notifyPayload = (message: string, options: NotifyOptions) => {
  const payload: { message: string; title?: string; email?: boolean } = { message }
  if (options.title !== undefined) {
    payload.title = options.title
  }
  if (options.email !== undefined) {
    payload.email = options.email
  }
  return payload
}

export const make = Effect.fnUntraced(function* make(options: ProxyClientOptions = {}) {
  const baseUrl = yield* resolveUrl(Option.fromUndefinedOr(options.url))
  const apiKey = yield* resolveApiKey(Option.fromUndefinedOr(options.apiKey))
  const client = yield* HttpApiClient.make(ProxyApi, { baseUrl }).pipe(Effect.provide(ApiKeyAuth.layerClient(apiKey)))

  const notify = (message: string, notifyOptions: NotifyOptions = {}) =>
    client.push
      .notify({ payload: notifyPayload(message, notifyOptions) })
      .pipe(
        Effect.catchTags({ HttpClientError: failWithProxyError, SchemaError: failWithProxyError }),
        Effect.withSpan("ProxyClient.notify"),
      )

  const generateImage = (prompt: string, imageOptions: ImageOptions = {}) =>
    client.images
      .generate({ payload: { prompt, options: imageOptions } })
      .pipe(
        Effect.catchTags({ HttpClientError: failWithProxyError, SchemaError: failWithProxyError }),
        Effect.withSpan("ProxyClient.generateImage"),
      )

  const backup = (name: string, bytes: Uint8Array) =>
    client.backups
      .upload({ params: { name }, headers: { "x-snapshot-size": bytes.byteLength }, payload: Stream.make(bytes) })
      .pipe(
        Effect.catchTags({ HttpClientError: failWithProxyError, SchemaError: failWithProxyError }),
        Effect.withSpan("ProxyClient.backup"),
      )

  const listBackups = client.backups
    .list()
    .pipe(
      Effect.catchTags({ HttpClientError: failWithProxyError, SchemaError: failWithProxyError }),
      Effect.withSpan("ProxyClient.listBackups"),
    )

  const listSnapshots = (name: string) =>
    client.backups
      .snapshots({ params: { name } })
      .pipe(
        Effect.catchTags({ HttpClientError: failWithProxyError, SchemaError: failWithProxyError }),
        Effect.withSpan("ProxyClient.listSnapshots"),
      )

  const downloadSnapshot = (name: string, id: string) =>
    client.backups
      .download({ params: { name, id } })
      .pipe(
        Effect.flatMap(Stream.mkUint8Array),
        Effect.catchTags({ HttpClientError: failWithProxyError, SchemaError: failWithProxyError }),
        Effect.withSpan("ProxyClient.downloadSnapshot"),
      )

  return ProxyClient.of({ notify, generateImage, backup, listBackups, listSnapshots, downloadSnapshot })
})

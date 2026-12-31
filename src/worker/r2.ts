import type * as Cloudflare from "@alchemy.run/cloudflare"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { Array, type Context, Effect, Option, Stream } from "effect"
import { BackupBucket, type StoredObject } from "./backups.ts"
import { toProxyError } from "./calls.ts"

type Client = Cloudflare.R2.ReadWriteBucketClient

const storedObject = (object: Cloudflare.R2.R2Object): StoredObject => ({
  key: object.key,
  size: object.size,
  uploaded: object.uploaded.getTime(),
})

const cursorOptions = (cursor: Option.Option<string>) =>
  Option.match(cursor, { onNone: () => ({}), onSome: (after) => ({ cursor: after }) })

const nextCursor = (page: Cloudflare.R2.Objects): Option.Option<string> => {
  if (page.truncated) {
    return Option.some(page.cursor)
  }
  return Option.none()
}

// R2 returns a page at a time; this follows the cursor to the end.
const listAll = Effect.fn("r2.listAll")(function* listAll(
  client: Client,
  prefix: string,
): Effect.fn.Return<Array<StoredObject>, Cloudflare.R2.R2Error, RuntimeContext> {
  const objects: Array<StoredObject> = []
  let cursor = Option.none<string>()
  do {
    const page = yield* client.list({ prefix, ...cursorOptions(cursor) })
    objects.push(...Array.map(page.objects, storedObject))
    cursor = nextCursor(page)
  } while (Option.isSome(cursor))
  return objects
})

// The backups bucket over the Worker's R2 binding, run in this request's RuntimeContext.
export const r2BackupBucket = (client: Client, runtime: Context.Context<RuntimeContext>) =>
  BackupBucket.of({
    put: (key, body, size) =>
      client
        .put(key, body, { contentLength: size })
        .pipe(Effect.mapBoth({ onSuccess: storedObject, onFailure: toProxyError }), Effect.provide(runtime)),
    list: (prefix) => listAll(client, prefix).pipe(Effect.mapError(toProxyError), Effect.provide(runtime)),
    get: (key) =>
      client.get(key).pipe(
        Effect.mapBoth({
          onSuccess: (object) =>
            Option.map(Option.fromNullOr(object), (found) => found.body.pipe(Stream.mapError(toProxyError))),
          onFailure: toProxyError,
        }),
        Effect.provide(runtime),
      ),
  })

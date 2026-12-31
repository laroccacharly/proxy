import { ApiKeyAuth, ApiKeyRoutes, CallingApiKey } from "api-key-auth"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema } from "effect/http-api"
import { MAX_BACKUP_NAME_LENGTH, MAX_SNAPSHOT_BYTES } from "./constants.ts"

// Any failure behind the proxy: an upstream error, its credentials missing on the Worker, or the Worker unreachable.
export class ProxyError extends Schema.TaggedError<ProxyError, { readonly brand: unique symbol }>()(
  "ProxyError",
  { message: Schema.String },
  { httpApiStatus: 502 },
) {}

// The Worker refused the request to cap spending on the upstream apis, or on backups.
export class RateLimited extends Schema.TaggedError<RateLimited, { readonly brand: unique symbol }>()(
  "RateLimited",
  { message: Schema.String },
  { httpApiStatus: 429 },
) {}

// Refused: a snapshot must carry at least one byte.
// oxlint-disable-next-line effecttsgo/error-payload-shadows-name -- wire payload kept as `name` for existing consumers
export class EmptySnapshot extends Schema.TaggedError<EmptySnapshot, { readonly brand: unique symbol }>()(
  "EmptySnapshot",
  { name: Schema.String },
  { httpApiStatus: 400 },
) {}

// No snapshot by that id under that backup name, for the calling key's name.
// oxlint-disable-next-line effecttsgo/error-payload-shadows-name -- wire payload kept as `name` for existing consumers
export class SnapshotNotFound extends Schema.TaggedError<SnapshotNotFound, { readonly brand: unique symbol }>()(
  "SnapshotNotFound",
  { name: Schema.String, id: Schema.String },
  { httpApiStatus: 404 },
) {}

// Mirrors ImageOptions from effect-lib/openai-image.
export const ImageOptions = Schema.Struct({
  aspect: Schema.optionalKey(Schema.Literals(["auto", "1:1", "16:9", "9:16", "3:2", "2:3"])),
  size: Schema.optionalKey(Schema.TemplateLiteral([Schema.Int, "x", Schema.Int])),
  quality: Schema.optionalKey(Schema.Literals(["auto", "low", "medium", "high"])),
  transparent: Schema.optionalKey(Schema.Boolean),
  model: Schema.optionalKey(Schema.String),
})

export type ImageOptions = typeof ImageOptions.Type

const Png = Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType: "image/png" }))

const HealthGroup = HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("check", "/health", {
    // `version`: the commit the Worker was deployed from.
    success: Schema.Struct({ status: Schema.Literal("ok"), version: Schema.String }),
  }),
)

// Refuses a call over the Worker's global rate limit, shared by every consumer.
export class RateLimitGuard extends HttpApiMiddleware.Service<RateLimitGuard>()("proxy/RateLimitGuard", {
  error: RateLimited,
}) {}

// Needs a key with the push scope. A middleware added later wraps the earlier ones, so Bearer runs before the rate
// limit and a call without a valid key spends none of it.
export class PushRoutes extends HttpApiGroup.make("push")
  .add(HttpApiEndpoint.get("check", "/api/push", { success: CallingApiKey }))
  // The Worker picks the recipient, so a leaked key can only notify the owner.
  .add(
    HttpApiEndpoint.post("notify", "/api/push", {
      payload: Schema.Struct({
        message: Schema.String,
        title: Schema.optionalKey(Schema.String),
        email: Schema.optionalKey(Schema.Boolean),
      }),
      error: [ProxyError, RateLimited],
    }),
  )
  .middleware(RateLimitGuard)
  .middleware(ApiKeyAuth.Bearer)
  .annotate(ApiKeyAuth.Scope, "push") {}

// Needs a key with the images scope; shares the global rate limit with push.
export class ImagesRoutes extends HttpApiGroup.make("images")
  .add(
    HttpApiEndpoint.post("generate", "/api/images/generate", {
      payload: Schema.Struct({ prompt: Schema.String, options: ImageOptions }),
      success: Png,
      error: [ProxyError, RateLimited],
    }),
  )
  .middleware(RateLimitGuard)
  .middleware(ApiKeyAuth.Bearer)
  .annotate(ApiKeyAuth.Scope, "images") {}

// One path segment: letters, digits, `.`, `_` and `-`, and not only dots, which a URL would resolve away.
export const BackupName = Schema.String.check(
  Schema.isPattern(new RegExp(`^(?!\\.+$)[\\w.-]{1,${MAX_BACKUP_NAME_LENGTH}}$`, "u"), {
    expected: `a backup name of letters, digits, '.', '_' and '-', at most ${MAX_BACKUP_NAME_LENGTH} characters`,
  }),
)

// When the snapshot was taken, then a random suffix, e.g. 20261218T123501123Z-1a2b3c4d; ids sort by time.
export const SnapshotId = Schema.String.check(
  Schema.isPattern(/^\d{8}T\d{9}Z-[\da-f]{8}$/u, { expected: "a snapshot id, e.g. 20261218T123501123Z-1a2b3c4d" }),
)

// The snapshot's length, which R2 needs before it reads the body.
const SnapshotSize = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: MAX_SNAPSHOT_BYTES }),
)

// `uploadedAt`: epoch milliseconds.
export const Snapshot = Schema.Struct({ name: BackupName, id: SnapshotId, size: Schema.Int, uploadedAt: Schema.Int })

export type Snapshot = typeof Snapshot.Type

// One backup name's snapshots, all kept: how many, their total bytes, and when the newest was uploaded.
export const BackupSummary = Schema.Struct({
  name: BackupName,
  snapshots: Schema.Int,
  bytes: Schema.Int,
  latestAt: Schema.Int,
})

export type BackupSummary = typeof BackupSummary.Type

// Refuses a backup call over the backups' own rate limit, so backups never spend the upstream apis' limit.
export class BackupsRateLimitGuard extends HttpApiMiddleware.Service<BackupsRateLimitGuard>()(
  "proxy/BackupsRateLimitGuard",
  { error: RateLimited },
) {}

const nameParams = { name: BackupName }

// Needs a key with the backups scope. Backups are scoped by the calling key's name, and only ever add snapshots: none is
// overwritten or deleted.
export class BackupsRoutes extends HttpApiGroup.make("backups")
  .add(
    HttpApiEndpoint.post("upload", "/api/backups/:name", {
      params: nameParams,
      headers: { "x-snapshot-size": SnapshotSize },
      payload: HttpApiSchema.StreamUint8Array({ maxBytes: MAX_SNAPSHOT_BYTES }),
      success: Snapshot,
      error: [ProxyError, RateLimited, EmptySnapshot],
    }),
  )
  .add(
    HttpApiEndpoint.get("list", "/api/backups", {
      success: Schema.Array(BackupSummary),
      error: [ProxyError, RateLimited],
    }),
  )
  // Newest first.
  .add(
    HttpApiEndpoint.get("snapshots", "/api/backups/:name", {
      params: nameParams,
      success: Schema.Array(Snapshot),
      error: [ProxyError, RateLimited],
    }),
  )
  .add(
    HttpApiEndpoint.get("download", "/api/backups/:name/:id", {
      params: { name: BackupName, id: SnapshotId },
      success: HttpApiSchema.StreamUint8Array(),
      error: [ProxyError, RateLimited, SnapshotNotFound],
    }),
  )
  .middleware(BackupsRateLimitGuard)
  .middleware(ApiKeyAuth.Bearer)
  .annotate(ApiKeyAuth.Scope, "backups") {}

// The Worker's API: /health with no key, the admin key routes, one set of routes per upstream api, then the backups.
export class ProxyApi extends HttpApi.make("proxy")
  .add(HealthGroup)
  .add(ApiKeyRoutes)
  .add(PushRoutes)
  .add(ImagesRoutes)
  .add(BackupsRoutes) {}

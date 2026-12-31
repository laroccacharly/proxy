import * as Cloudflare from "@alchemy.run/cloudflare"
import type { RateLimit } from "@cloudflare/workers-types"
import { D1Client } from "@effect/sql-d1"
import { ALCHEMY_DEV } from "alchemy"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { Config, Effect, Layer, Option, String } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import * as Deploy from "effect-lib/deploy"
import { BackupBucket } from "./backups.ts"
import { Background, backupsRateLimitGuard, rateLimitGuard, respondToFailures, routes } from "./http.ts"
import { r2BackupBucket } from "./r2.ts"

// `true` skips the rate limit. Set only under `alchemy dev`.
const rateLimiterDisabled = Config.String("DISABLE_RATE_LIMITER").pipe(
  Config.map((value) => value === "true"),
  Config.withDefault(false),
)

// The variables only `alchemy dev` sets.
const devEnv = (isDev: boolean): Record<string, string> => {
  if (isDev) {
    return { DISABLE_RATE_LIMITER: "true" }
  }
  return {}
}

// `{ [name]: value }` when the variable is set, else nothing.
const optionalEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Config.map(Option.match({ onNone: () => ({}), onSome: (value) => ({ [name]: value }) })),
  )

// The upstreams' secrets and Lake's, from the environment, required under `alchemy dev` too. PUSH_ORIGIN, OPENAI_ORIGIN,
// CMAIL_ORIGIN and CMAIL_URL are optional: the tests point them at fake upstreams.
const secretsEnv = Effect.gen(function* secretsEnv() {
  return {
    PUSH_APP_TOKEN: yield* Config.Redacted("PUSH_APP_TOKEN"),
    PUSH_USER_KEY: yield* Config.Redacted("PUSH_USER_KEY"),
    OPENAI_API_KEY: yield* Config.Redacted("OPENAI_API_KEY"),
    LAKE_URL: yield* Config.String("LAKE_URL"),
    PROXY_LAKE_API_KEY: yield* Config.Redacted("PROXY_LAKE_API_KEY"),
    CMAIL_API_KEY: yield* Config.Redacted("CMAIL_API_KEY"),
    ...(yield* optionalEnv("PUSH_ORIGIN")),
    ...(yield* optionalEnv("OPENAI_ORIGIN")),
    ...(yield* optionalEnv("CMAIL_ORIGIN")),
    ...(yield* optionalEnv("CMAIL_URL")),
  }
})

// Where the Worker is reached: PROXY_URL, required on deploy; under `alchemy dev`, the dev server.
const proxyUrlOf = Effect.fn("worker.proxyUrlOf")(function* proxyUrlOf(
  devPort: number,
): Effect.fn.Return<string, Config.ConfigError> {
  if (yield* ALCHEMY_DEV) {
    return `http://localhost:${devPort}`
  }
  return yield* Config.String("PROXY_URL")
})

// A host other than workers.dev, which Cloudflare serves without one, is attached as a custom domain.
const domainOf = (proxyUrl: string): { readonly domain?: string } => {
  const { hostname } = new URL(proxyUrl)
  if (hostname === "localhost" || String.endsWith(".workers.dev")(hostname)) {
    return {}
  }
  return { domain: hostname }
}

// One constant key per limit: every consumer shares it, which bounds the upstream cost, or the backups' storage.
const rateLimitCheck = (rateLimit: RateLimit, key: string, isDisabled: boolean) => {
  if (isDisabled) {
    return Effect.succeed(true)
  }
  // oxlint-disable-next-line ts-lint/no-try-promise -- Cloudflare RateLimit binding returns a native Promise
  return Effect.promise(() => rateLimit.limit({ key })).pipe(Effect.map((outcome) => outcome.success))
}

export default class Worker extends Cloudflare.Worker<Worker>()(
  "Worker",
  Effect.gen(function* workerProps() {
    const devPort = yield* Config.Int("DEV_PORT").pipe(Config.withDefault(1340))
    const proxyUrl = yield* proxyUrlOf(devPort)
    const isDev = yield* ALCHEMY_DEV
    return {
      name: "proxy",
      main: import.meta.url,
      compatibility: {
        // Must not be newer than what Alchemy's bundled workerd supports.
        date: "2026-09-01",
      },
      // `alchemy dev` serves the Worker here. Strict, so a test can rely on the port.
      dev: {
        port: devPort,
        strictPort: true,
      },
      ...domainOf(proxyUrl),
      // `bun run pack:client` puts proxy-client's tarball here; requests for it are served before the Worker runs.
      assets: "./dist/assets",
      env: {
        ...devEnv(isDev),
        ...(yield* secretsEnv),
        PROXY_ADMIN_API_KEY: yield* Config.Redacted("PROXY_ADMIN_API_KEY"),
        // The Worker reads its props again when it runs, so it needs the URL it was deployed for.
        PROXY_URL: proxyUrl,
        // The commit deployed, read again when the Worker runs; this checkout's under `alchemy dev`.
        DEPLOY_VERSION: yield* Deploy.workerVersion(import.meta.dir),
      },
    }
  }),
  Effect.gen(function* worker() {
    const database = yield* Cloudflare.D1.Database("Proxy", { name: "proxy", migrations: "./migrations" })
    const db = yield* Cloudflare.D1.QueryDatabase(database)
    const limiter = yield* Cloudflare.RateLimit("API", { namespaceId: 2402, simple: { limit: 30, period: 60 } })
    // Not "Backups": its binding would take the bucket's name, and one of the two would be dropped.
    const backupsLimiter = yield* Cloudflare.RateLimit("BackupsRateLimit", {
      namespaceId: 2403,
      simple: { limit: 60, period: 60 },
    })
    // Private: no r2.dev domain, no custom domain. Kept when the stack is destroyed, since it holds the only copies.
    const backupsBucket = yield* Cloudflare.R2.Bucket("Backups", { name: "proxy-backups" }).pipe(RemovalPolicy.retain())
    const backups = yield* Cloudflare.R2.ReadWriteBucket(backupsBucket)
    // Built for each request: the bindings are only reachable inside one.
    const handleFetch = Effect.gen(function* handleFetch() {
      const sql = D1Client.layer({ db: yield* db.raw })
      // This request's own, which waitUntil needs.
      const executionContext = yield* Cloudflare.WorkerExecutionContext
      const runtime = yield* Effect.context<RuntimeContext>()
      const isDisabled = yield* rateLimiterDisabled
      const limiterRaw = yield* limiter.raw
      const backupsLimiterRaw = yield* backupsLimiter.raw
      const guard = rateLimitGuard(rateLimitCheck(limiterRaw, "api", isDisabled))
      const backupsGuard = backupsRateLimitGuard(rateLimitCheck(backupsLimiterRaw, "backups", isDisabled))
      const bucket = Layer.succeed(BackupBucket, r2BackupBucket(backups, runtime))
      // This request's ctx.waitUntil.
      const background = Layer.succeed(
        Background,
        Background.of({ run: (effect) => executionContext.waitUntil(effect).pipe(Effect.provide(runtime)) }),
      )
      const handle = yield* HttpRouter.toHttpEffect(
        routes.pipe(Layer.provide([guard, backupsGuard, background, bucket, sql, HttpServer.layerServices])),
      )
      return yield* respondToFailures(handle)
    })
    return { fetch: handleFetch.pipe(Effect.orDie) }
  }).pipe(
    Effect.provide([
      Cloudflare.D1.QueryDatabaseBinding,
      Cloudflare.Workers.RateLimitBinding,
      Cloudflare.R2.ReadWriteBucketBinding,
    ]),
  ),
) {}

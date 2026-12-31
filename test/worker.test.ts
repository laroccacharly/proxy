// The Worker's HttpApi in Bun, over SQLite in memory with the tables from ./migrations, behind a real port so the
// typed client and the `proxy keys` command reach it as they would the Worker. A fake Pushover and a fake OpenAI
// stand in upstream, a fake Lake records the pushes and the backups, a fake cmail handles email copies, and a map
// stands in for the backups' R2 bucket.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import {
  Array,
  Clock,
  ConfigProvider,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Order,
  Path,
  pipe,
  Stream,
  String,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http"
import { SqlClient } from "effect/sql"
import type { NewEvent } from "lake-client"
import { ProxyError } from "../client/api.ts"
import { ProxyClient } from "../client/index.ts"
import { BackupBucket, type StoredObject } from "../src/worker/backups.ts"
import { Background, backupsRateLimitGuard, rateLimitGuard, routes } from "../src/worker/http.ts"
import { checkPush as checkPushAt, clientOf as clientAt, outcome, run, runKeys as runSupportKeys } from "./support.ts"

const ADMIN_API_KEY = "test-proxy-admin-api-key"
const PUSH_APP_TOKEN = "test-push-app-token"
const PUSH_USER_KEY = "test-push-user-key"
const OPENAI_API_KEY = "test-openai-api-key"
const LAKE_API_KEY = "lake_test-proxy-lake-api-key"
const CMAIL_API_KEY = "test-cmail-api-key"
const FAKE_PNG = "fake-png-bytes"
const VERSION = "test-version"
const migrationsDir = Bun.fileURLToPath(new URL("../migrations", import.meta.url))

// The statements of ./migrations, in the order alchemy applies them.
const migrationStatements = await Effect.runPromise(
  Effect.gen(function* readMigrations() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const files = yield* fs.readDirectory(migrationsDir)
    const sorted = Array.sort(files, Order.String)
    const contents = yield* Effect.forEach(sorted, (name) => fs.readFileString(path.join(migrationsDir, name)), {
      concurrency: 1,
    })
    return pipe(
      contents,
      Array.flatMap((content) => String.split(/;\n/u)(content)),
      Array.map(String.trim),
      Array.filter((statement) => statement !== ""),
    )
  }).pipe(Effect.provide(BunServices.layer)),
)

const migratedSqlite = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    for (const statement of migrationStatements) {
      yield* sql.unsafe(statement)
    }
  }),
).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))

// Answers like Pushover, and keeps what it gets; `rejecting` makes it refuse with `status: 0` and its reasons.
const fakePushover = {
  received: [] as Array<Record<string, string>>,
  rejecting: false,
}
const pushover = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: {
    "/1/messages.json": {
      POST: async (request) => {
        fakePushover.received.push(await request.json())
        if (fakePushover.rejecting) {
          return Response.json({ status: 0, errors: ["application token is invalid"] }, { status: 400 })
        }
        return Response.json({ status: 1, request: "r" })
      },
    },
  },
})

// Answers like OpenAI Images: a base64 PNG, or a 500 for the prompt "fail"; keeps the bearer and the prompt it gets.
const fakeOpenAI = {
  received: [] as Array<{
    readonly authorization: Option.Option<string>
    readonly prompt: string
    readonly size: string
  }>,
}
const openai = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: {
    "/v1/images/generations": {
      POST: async (request) => {
        const body = (await request.json()) as { prompt: string; size: string }
        fakeOpenAI.received.push({
          authorization: Option.fromNullOr(request.headers.get("authorization")),
          prompt: body.prompt,
          size: body.size,
        })
        if (body.prompt === "fail") {
          return Response.json({ error: { message: "upstream exploded" } }, { status: 500 })
        }
        return Response.json({ data: [{ b64_json: Buffer.from(FAKE_PNG).toString("base64") }] })
      },
    },
  },
})

// Answers like Lake's POST /events, and keeps the bearer and the event it gets; `down` makes it answer 503.
const fakeLake = {
  received: [] as Array<{ readonly authorization: Option.Option<string>; readonly event: NewEvent }>,
  down: false,
}
const lake = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: {
    "/events": {
      POST: async (request) => {
        if (fakeLake.down) {
          return new Response("down", { status: 503 })
        }
        fakeLake.received.push({
          authorization: Option.fromNullOr(request.headers.get("authorization")),
          event: await request.json(),
        })
        return Response.json({ ids: ["01JB0000000000000000000000"] })
      },
    },
  },
})

// Answers like cmail's POST /api/email/notify, and keeps the bearer and payload it gets; `down` makes it answer 503.
const fakeCmail = {
  received: [] as Array<{
    readonly authorization: Option.Option<string>
    readonly title: string
    readonly body: string
  }>,
  down: false,
}
const cmail = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  routes: {
    "/api/email/notify": {
      POST: async (request) => {
        if (fakeCmail.down) {
          return new Response("down", { status: 503 })
        }
        const payload = (await request.json()) as { readonly title: string; readonly body: string }
        fakeCmail.received.push({
          authorization: Option.fromNullOr(request.headers.get("authorization")),
          title: payload.title,
          body: payload.body,
        })
        return Response.json(
          {
            id: 1,
            messageId: "<test@cmail.example>",
            to: "owner@example.com",
            from: "notify@example.com",
            title: payload.title,
          },
          { status: 201 },
        )
      },
    },
  },
})

// The Worker's env, as `alchemy dev` would set it.
const workerEnv = {
  PROXY_ADMIN_API_KEY: ADMIN_API_KEY,
  PUSH_APP_TOKEN,
  PUSH_USER_KEY,
  PUSH_ORIGIN: pushover.url.origin,
  OPENAI_API_KEY,
  OPENAI_ORIGIN: openai.url.origin,
  LAKE_URL: lake.url.origin,
  PROXY_LAKE_API_KEY: LAKE_API_KEY,
  CMAIL_API_KEY,
  CMAIL_ORIGIN: cmail.url.origin,
  DEPLOY_VERSION: VERSION,
}

// Like R2 behind the binding: a body must be exactly as long as declared, as FixedLengthStream makes it, and a key is never
// written twice.
const fakeBucket = () => {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly uploaded: number }>()
  const fail = (message: string) => Effect.fail(new ProxyError({ message }))
  const storedObject = ([key, { bytes, uploaded }]: [
    string,
    { readonly bytes: Uint8Array; readonly uploaded: number },
  ]): StoredObject => ({
    key,
    size: bytes.byteLength,
    uploaded,
  })
  const put = Effect.fn("fakeBucket.put")(function* put(
    key: string,
    body: Stream.Stream<Uint8Array, ProxyError>,
    size: number,
  ) {
    const bytes = yield* Stream.mkUint8Array(body).pipe(
      Effect.mapError(() => new ProxyError({ message: "body failed" })),
    )
    if (bytes.byteLength !== size) {
      return yield* fail(`declared ${size} bytes, sent ${bytes.byteLength}`)
    }
    if (objects.has(key)) {
      return yield* fail(`${key} written twice`)
    }
    const uploaded = yield* Clock.currentTimeMillis
    objects.set(key, { bytes, uploaded })
    return { key, size: bytes.byteLength, uploaded }
  })
  return {
    objects,
    layer: Layer.succeed(
      BackupBucket,
      BackupBucket.of({
        put,
        list: (prefix) =>
          Effect.sync(() =>
            pipe(
              [...objects],
              Array.filter(([key]) => String.startsWith(prefix)(key)),
              Array.map(storedObject),
            ),
          ),
        get: (key) =>
          Effect.sync(() => Option.map(Option.fromUndefinedOr(objects.get(key)), ({ bytes }) => Stream.make(bytes))),
      }),
    ),
  }
}

interface TestWorker {
  readonly url: string
  // How many calls reached the rate limit.
  readonly rateLimitCalls: () => number
  // Every object in the backups bucket, by key.
  readonly backupObjects: () => ReadonlyArray<string>
  // Writes an object straight into the fake bucket, bypassing the API.
  readonly putRawBackupObject: (key: string, bytes: Uint8Array) => void
  // Until the work the requests so far left in the Background is done.
  readonly settled: () => Promise<void>
  // Warning log lines recorded by the Worker.
  readonly warnings: () => ReadonlyArray<string>
  readonly clearWarnings: () => void
  readonly stop: () => Promise<void>
}

// A fresh database and bucket each, and rate limits that let everything through, or nothing.
const startWorker = (options: {
  readonly withinRateLimit: boolean
  readonly withinBackupsRateLimit?: boolean
}): TestWorker => {
  let rateLimitCalls = 0
  const isWithinRateLimit = Effect.sync(() => {
    rateLimitCalls++
    return options.withinRateLimit
  })
  const bucket = fakeBucket()
  const isWithinBackupsRateLimit = Effect.succeed(options.withinBackupsRateLimit ?? options.withinRateLimit)
  const warnings: Array<string> = []
  const captureWarnings = Logger.make((log) => {
    if (log.logLevel === "Warn") {
      warnings.push(globalThis.String(log.message))
    }
  })
  // Like ctx.waitUntil: the work runs on its own, with the caller's context, and the request doesn't wait for it.
  const pending: Array<Promise<void>> = []
  const background = Layer.succeed(
    Background,
    Background.of({
      run: (effect) =>
        Effect.context().pipe(
          Effect.flatMap((context) => Effect.sync(() => pending.push(Effect.runPromiseWith(context)(effect)))),
        ),
    }),
  )
  const { handler, dispose } = HttpRouter.toWebHandler(
    routes.pipe(
      Layer.provide([
        rateLimitGuard(isWithinRateLimit),
        backupsRateLimitGuard(isWithinBackupsRateLimit),
        background,
        bucket.layer,
        migratedSqlite,
        HttpServer.layerServices,
      ]),
      Layer.provide(Logger.layer([captureWarnings])),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(workerEnv))),
    ),
    { disableLogger: true },
  )
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => handler(request) })
  return {
    url: server.url.origin,
    rateLimitCalls: () => rateLimitCalls,
    backupObjects: () => [...bucket.objects.keys()],
    putRawBackupObject: (key, bytes) => {
      bucket.objects.set(key, { bytes, uploaded: DateTime.nowUnsafe().epochMilliseconds })
    },
    settled: async () => {
      await Promise.all(pending)
    },
    warnings: () => [...warnings],
    clearWarnings: () => {
      warnings.length = 0
    },
    stop: async () => {
      await server.stop(true)
      await dispose()
    },
  }
}

const runKeys = (worker: TestWorker, args: ReadonlyArray<string>, adminKey = ADMIN_API_KEY) =>
  runSupportKeys(worker.url, adminKey, args)

const clientOf = (worker: TestWorker, credentials: { readonly key?: string; readonly admin?: string } = {}) =>
  clientAt(worker.url, credentials)

const checkPush = (worker: TestWorker, credentials: { readonly key?: string; readonly admin?: string }) =>
  checkPushAt(worker.url, credentials)

const createKey = (worker: TestWorker, name: string, scopes: readonly [string, ...Array<string>]) =>
  run(
    clientOf(worker, { admin: ADMIN_API_KEY }).pipe(
      Effect.flatMap((client) => client.apiKeys.create({ payload: { name, scopes } })),
    ),
  ).then((created) => created.key)

let worker: TestWorker

beforeAll(() => {
  worker = startWorker({ withinRateLimit: true })
})

afterAll(async () => {
  await worker.stop()
  await pushover.stop(true)
  await openai.stop(true)
  await lake.stop(true)
  await cmail.stop(true)
})

test("/health answers the version with no key", async () => {
  const health = await run(clientOf(worker).pipe(Effect.flatMap((client) => client.health.check())))
  expect(health).toEqual({ status: "ok", version: VERSION })
})

describe("proxy keys", () => {
  test("create prints only the new pxy_ key, which may push", async () => {
    const created = await runKeys(worker, ["create", "laptop", "--scope", "push"])
    expect(created.exitCode).toBe(0)
    expect(created.stdout).toMatch(/^pxy_[\w-]{43}$/u)

    const caller = await run(checkPush(worker, { key: created.stdout }))
    expect(caller.name).toBe("laptop")
    expect(caller.scopes).toEqual(["push"])
  })

  test("list shows a key by its id, revoke by that id makes it answer 401", async () => {
    const key = await createKey(worker, "agent", ["push"])
    const { id } = await run(checkPush(worker, { key }))

    const listed = await runKeys(worker, ["list"])
    expect(listed.stdout).toContain(id)
    expect(listed.stdout).not.toContain(key)

    const revoked = await runKeys(worker, ["revoke", id])
    expect(revoked.exitCode).toBe(0)
    expect(await outcome(checkPush(worker, { key }))).toBe("Unauthorized")
    expect((await runKeys(worker, ["list"])).stdout).toMatch(new RegExp(`${id}.*revoked`, "u"))
  })

  test("delete by id makes the key answer 401 and leave the list", async () => {
    const key = await createKey(worker, "temporary", ["push"])
    const { id } = await run(checkPush(worker, { key }))
    const deleted = await runKeys(worker, ["delete", id])
    expect(deleted.exitCode).toBe(0)
    expect(await outcome(checkPush(worker, { key }))).toBe("Unauthorized")
    expect((await runKeys(worker, ["list"])).stdout).not.toContain(id)
  })

  test("a wrong admin key fails in one line", async () => {
    const listed = await runKeys(worker, ["list"], "not-the-admin-key")
    expect(listed.exitCode).not.toBe(0)
    expect(listed.stderr).toContain("refused the admin key")
  })

  test("only the push, images and backups scopes, or all, are accepted", async () => {
    const created = await runKeys(worker, ["create", "x", "--scope", "push", "--scope", "images", "--scope", "backups"])
    expect(created.exitCode).toBe(0)
    const refused = await outcome(
      clientOf(worker, { admin: ADMIN_API_KEY }).pipe(
        Effect.flatMap((client) => client.apiKeys.create({ payload: { name: "x", scopes: ["mail"] } })),
      ),
    )
    expect(refused).toBe("UnknownScope")
  })

  test("migrations check passes on ./migrations", async () => {
    const checked = await runKeys(worker, ["migrations", "check", migrationsDir])
    expect(checked.stderr).toContain("unedited")
    expect(checked.exitCode).toBe(0)
  })
})

describe("/api/push", () => {
  test("no key and a wrong key get 401", async () => {
    expect(await outcome(checkPush(worker, {}))).toBe("Unauthorized")
    expect(await outcome(checkPush(worker, { key: "pxy_not-a-key" }))).toBe("Unauthorized")
  })

  test("a key without the push scope gets 403", async () => {
    const key = await createKey(worker, "painter", ["images"])
    expect(await outcome(checkPush(worker, { key }))).toBe("Forbidden")
  })

  test("the two kinds of key are never interchangeable", async () => {
    const key = await createKey(worker, "laptop", ["all"])
    expect(await outcome(checkPush(worker, { key: ADMIN_API_KEY }))).toBe("Unauthorized")
    const listedWithConsumerKey = clientOf(worker, { admin: key }).pipe(
      Effect.flatMap((client) => client.apiKeys.list({ query: {} })),
    )
    expect(await outcome(listedWithConsumerKey)).toBe("Unauthorized")
  })
})

describe("ProxyClient.notify", () => {
  const notify = (apiKey: string, message: string, options?: { readonly title?: string; readonly email?: boolean }) =>
    ProxyClient.use((client) => client.notify(message, options)).pipe(
      Effect.provide(ProxyClient.layer({ url: worker.url, apiKey })),
    )

  const notifyOutcome = (apiKey: string, options?: { readonly title?: string; readonly email?: boolean }) =>
    Effect.runPromise(
      notify(apiKey, "hi", options).pipe(
        Effect.as("ok"),
        Effect.catch((error) => Effect.succeed(error._tag)),
      ),
    )

  test("the fake Pushover gets the message, the title, and the Worker's token and user key", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    fakePushover.received = []
    await Effect.runPromise(notify(key, "build done", { title: "ci" }))
    expect(fakePushover.received).toEqual([
      { token: PUSH_APP_TOKEN, user: PUSH_USER_KEY, message: "build done", title: "ci" },
    ])
  })

  test("layer() reads PROXY_URL and PROXY_API_KEY from the environment", async () => {
    const key = await createKey(worker, "agent", ["push"])
    fakePushover.received = []
    await Effect.runPromise(
      ProxyClient.use((client) => client.notify("from the env")).pipe(
        Effect.provide(
          ProxyClient.layer().pipe(
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ PROXY_URL: worker.url, PROXY_API_KEY: key })),
            ),
          ),
        ),
      ),
    )
    expect(Array.map(fakePushover.received, ({ message }) => message)).toEqual(["from the env"])
  })

  test("a wrong key, a revoked key and the admin key get Unauthorized, a key without the push scope Forbidden, and none reach Pushover", async () => {
    const painter = await createKey(worker, "painter", ["images"])
    const revoked = await createKey(worker, "old", ["push"])
    const { id } = await run(checkPush(worker, { key: revoked }))
    await run(
      clientOf(worker, { admin: ADMIN_API_KEY }).pipe(
        Effect.flatMap((client) => client.apiKeys.revoke({ params: { id } })),
      ),
    )
    fakePushover.received = []
    expect(await notifyOutcome("pxy_not-a-key")).toBe("Unauthorized")
    expect(await notifyOutcome(revoked)).toBe("Unauthorized")
    expect(await notifyOutcome(ADMIN_API_KEY)).toBe("Unauthorized")
    expect(await notifyOutcome(painter)).toBe("Forbidden")
    expect(fakePushover.received).toEqual([])
  })

  test("Pushover answering status 0 is a ProxyError with its reasons", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    fakePushover.rejecting = true
    const error = await Effect.runPromise(notify(key, "hi").pipe(Effect.flip)).finally(() => {
      fakePushover.rejecting = false
    })
    expect(error._tag).toBe("ProxyError")
    expect(error.message).toContain("application token is invalid")
  })

  test("a push sent is recorded in Lake as push.sent, by the calling key's name, with the Worker's Lake key", async () => {
    const key = await createKey(worker, "recorder", ["push"])
    fakeLake.received = []
    const before = DateTime.nowUnsafe().epochMilliseconds
    await Effect.runPromise(notify(key, "deployed", { title: "ci" }))
    await worker.settled()
    expect(fakeLake.received).toEqual([
      {
        authorization: Option.some(`Bearer ${LAKE_API_KEY}`),
        event: {
          source: "proxy",
          type: "push.sent",
          occurred_at: expect.any(Number),
          subject: "recorder",
          data: { message: "deployed", title: "ci" },
        },
      },
    ])
    expect(fakeLake.received[0]?.event.occurred_at).toBeGreaterThanOrEqual(before)
  })

  test("a push Pushover refuses, or a call refused, records nothing in Lake", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    const painter = await createKey(worker, "painter", ["images"])
    fakeLake.received = []
    fakePushover.rejecting = true
    const outcomes = await Promise.all([notifyOutcome(key), notifyOutcome(painter)]).finally(() => {
      fakePushover.rejecting = false
    })
    await worker.settled()
    expect(outcomes).toEqual(["ProxyError", "Forbidden"])
    expect(fakeLake.received).toEqual([])
  })

  test("Lake down doesn't fail the push", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    fakeLake.down = true
    fakePushover.received = []
    const pushed = await notifyOutcome(key)
    await worker.settled().finally(() => {
      fakeLake.down = false
    })
    expect(pushed).toBe("ok")
    expect(Array.map(fakePushover.received, ({ message }) => message)).toEqual(["hi"])
  })

  test("email omitted or false does not call cmail", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    fakeCmail.received = []
    await Effect.runPromise(notify(key, "no email", { title: "ci" }))
    await Effect.runPromise(notify(key, "explicit false", { title: "ci", email: false }))
    await worker.settled()
    expect(fakeCmail.received).toEqual([])
  })

  test("email: true sends a cmail notification with the Worker's key, title, body, and records email in Lake", async () => {
    const key = await createKey(worker, "pulse", ["push"])
    fakePushover.received = []
    fakeCmail.received = []
    fakeLake.received = []
    await Effect.runPromise(notify(key, "host silent", { title: "Pulse: host silent", email: true }))
    await worker.settled()
    expect(fakePushover.received).toEqual([
      { token: PUSH_APP_TOKEN, user: PUSH_USER_KEY, message: "host silent", title: "Pulse: host silent" },
    ])
    expect(fakeCmail.received).toEqual([
      { authorization: Option.some(`Bearer ${CMAIL_API_KEY}`), title: "Pulse: host silent", body: "host silent" },
    ])
    expect(Array.map(fakeLake.received, ({ event }) => event)).toEqual([
      {
        source: "proxy",
        type: "push.sent",
        occurred_at: expect.any(Number),
        subject: "pulse",
        data: { message: "host silent", title: "Pulse: host silent", email: true },
      },
    ])
  })

  test("email: true uses a non-empty fallback title when title is omitted or blank", async () => {
    const key = await createKey(worker, "cron", ["push"])
    fakeCmail.received = []
    await Effect.runPromise(notify(key, "job finished", { email: true }))
    await Effect.runPromise(notify(key, "blank title", { title: "   ", email: true }))
    await worker.settled()
    expect(fakeCmail.received).toEqual([
      {
        authorization: Option.some(`Bearer ${CMAIL_API_KEY}`),
        title: "Push notification (cron)",
        body: "job finished",
      },
      { authorization: Option.some(`Bearer ${CMAIL_API_KEY}`), title: "Push notification (cron)", body: "blank title" },
    ])
  })

  test("cmail down logs a warning and does not fail ProxyClient.notify", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    fakeCmail.down = true
    fakePushover.received = []
    worker.clearWarnings()
    const pushed = await notifyOutcome(key, { title: "ci", email: true })
    await worker.settled().finally(() => {
      fakeCmail.down = false
    })
    expect(pushed).toBe("ok")
    expect(Array.map(fakePushover.received, ({ message }) => message)).toEqual(["hi"])
    expect(
      Array.some(
        worker.warnings(),
        (line) => String.includes("not sent via cmail")(line) && String.includes("Status (503)")(line),
      ),
    ).toBe(true)
  })

  test("Pushover refusing a push with email: true does not call cmail", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    fakeCmail.received = []
    fakePushover.rejecting = true
    const result = await notifyOutcome(key, { title: "ci", email: true }).finally(() => {
      fakePushover.rejecting = false
    })
    await worker.settled()
    expect(result).toBe("ProxyError")
    expect(fakeCmail.received).toEqual([])
  })

  test("with no url, no PROXY_URL and none built in, the client fails with a ProxyError naming PROXY_URL", async () => {
    const error = await Effect.runPromise(
      ProxyClient.use((client) => client.notify("hi")).pipe(
        Effect.provide(
          ProxyClient.layer({ apiKey: "pxy_x" }).pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
          ),
        ),
        Effect.flip,
      ),
    )
    expect(error._tag).toBe("ProxyError")
    expect(error.message).toContain("PROXY_URL")
  })

  test("an unreachable Worker is a ProxyError", async () => {
    const error = await Effect.runPromise(
      ProxyClient.use((client) => client.notify("hi")).pipe(
        Effect.provide(ProxyClient.layer({ url: "http://127.0.0.1:1", apiKey: "pxy_x" })),
        Effect.flip,
      ),
    )
    expect(error._tag).toBe("ProxyError")
  })
})

describe("ProxyClient.generateImage", () => {
  const generateImage = (apiKey: string, prompt: string) =>
    ProxyClient.use((client) => client.generateImage(prompt, { aspect: "1:1" })).pipe(
      Effect.provide(ProxyClient.layer({ url: worker.url, apiKey })),
    )

  test("the client gets the fake OpenAI's PNG, generated with the Worker's key", async () => {
    const key = await createKey(worker, "painter", ["images"])
    fakeOpenAI.received = []
    const png = await Effect.runPromise(generateImage(key, "a cat"))
    expect(new TextDecoder().decode(png)).toBe(FAKE_PNG)
    expect(fakeOpenAI.received).toEqual([
      { authorization: Option.some(`Bearer ${OPENAI_API_KEY}`), prompt: "a cat", size: "1024x1024" },
    ])
  })

  test("an upstream failure is a ProxyError with OpenAI's message", async () => {
    const key = await createKey(worker, "painter", ["images"])
    const error = await Effect.runPromise(generateImage(key, "fail").pipe(Effect.flip))
    expect(error._tag).toBe("ProxyError")
    expect(error.message).toContain("upstream exploded")
  })

  test("a key with only the push scope gets Forbidden and reaches no OpenAI", async () => {
    const key = await createKey(worker, "laptop", ["push"])
    fakeOpenAI.received = []
    const error = await Effect.runPromise(generateImage(key, "a cat").pipe(Effect.flip))
    expect(error._tag).toBe("Forbidden")
    expect(fakeOpenAI.received).toEqual([])
  })
})

describe("ProxyClient backups", () => {
  const withClient = <A, E>(apiKey: string, use: (client: ProxyClient["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(ProxyClient.use(use).pipe(Effect.provide(ProxyClient.layer({ url: worker.url, apiKey }))))

  const failureOf = <A, E extends { readonly _tag: string; readonly message: string }>(
    apiKey: string,
    use: (client: ProxyClient["Service"]) => Effect.Effect<A, E>,
  ) => withClient(apiKey, (client) => Effect.flip(use(client)))

  const bytesOf = (text: string) => new TextEncoder().encode(text)

  test("a backup comes back byte for byte from its snapshot", async () => {
    const key = await createKey(worker, "laptop", ["backups"])
    const content = bytesOf("sqlite bytes")
    const snapshot = await withClient(key, (client) => client.backup("memo.sqlite", content))
    expect(snapshot).toMatchObject({ name: "memo.sqlite", size: content.byteLength })
    expect(snapshot.id).toMatch(/^\d{8}T\d{9}Z-[\da-f]{8}$/u)
    const downloaded = await withClient(key, (client) => client.downloadSnapshot("memo.sqlite", snapshot.id))
    expect(downloaded).toEqual(content)
  })

  test("every backup is a new snapshot: none is overwritten, listed newest first, summed per name", async () => {
    const key = await createKey(worker, "desktop", ["backups"])
    const first = await withClient(key, (client) => client.backup("notes", bytesOf("v1")))
    // Distinct millisecond so `second.id` sorts after `first.id` by timestamp, not by random suffix.
    await Bun.sleep(2)
    const second = await withClient(key, (client) => client.backup("notes", bytesOf("version 2")))
    const photos = await withClient(key, (client) => client.backup("photos", bytesOf("jpeg")))

    const snapshots = await withClient(key, (client) => client.listSnapshots("notes"))
    expect(snapshots).toEqual([second, first])
    expect(await withClient(key, (client) => client.downloadSnapshot("notes", first.id))).toEqual(bytesOf("v1"))

    const summaries = await withClient(key, (client) => client.listBackups)
    expect(summaries).toEqual([
      { name: "notes", snapshots: 2, bytes: 11, latestAt: second.uploadedAt },
      { name: "photos", snapshots: 1, bytes: 4, latestAt: photos.uploadedAt },
    ])
  })

  test("an empty backup is refused with EmptySnapshot", async () => {
    const key = await createKey(worker, "empty-caller", ["backups"])
    fakeLake.received = []
    const before = worker.backupObjects().length
    const error = await failureOf(key, (client) => client.backup("empty", new Uint8Array(0)))
    expect(error._tag).toBe("EmptySnapshot")
    expect(worker.backupObjects()).toHaveLength(before)
    await worker.settled()
    expect(fakeLake.received).toEqual([])
  })

  test("stray objects in the bucket that aren't valid snapshots are ignored", async () => {
    const key = await createKey(worker, "messy", ["backups"])
    const valid = await withClient(key, (client) => client.backup("notes", bytesOf("ok")))
    worker.putRawBackupObject("backups/messy/notes/", new Uint8Array(0))
    worker.putRawBackupObject("backups/messy/notes/not-a-snapshot-id", bytesOf("junk"))
    worker.putRawBackupObject("backups/messy/../20261218T123501123Z-1a2b3c4d", bytesOf("junk"))

    expect(await withClient(key, (client) => client.listSnapshots("notes"))).toEqual([valid])
    expect(await withClient(key, (client) => client.listBackups)).toEqual([
      { name: "notes", snapshots: 1, bytes: 2, latestAt: valid.uploadedAt },
    ])
  })

  test("a key sees only its own backups, stored under its name", async () => {
    const owner = await createKey(worker, "owner", ["backups"])
    const other = await createKey(worker, "other", ["backups"])
    const snapshot = await withClient(owner, (client) => client.backup("secret", bytesOf("mine")))
    expect(worker.backupObjects()).toContain(`backups/owner/secret/${snapshot.id}`)
    expect(await withClient(other, (client) => client.listSnapshots("secret"))).toEqual([])
    expect(await withClient(other, (client) => client.listBackups)).toEqual([])
    expect((await failureOf(other, (client) => client.downloadSnapshot("secret", snapshot.id)))._tag).toBe(
      "SnapshotNotFound",
    )
  })

  test("an unknown snapshot is SnapshotNotFound", async () => {
    const key = await createKey(worker, "laptop", ["backups"])
    expect(
      (await failureOf(key, (client) => client.downloadSnapshot("nothing", "20261218T123501123Z-1a2b3c4d")))._tag,
    ).toBe("SnapshotNotFound")
  })

  test("a name that isn't one path segment is refused before it reaches the bucket", async () => {
    const key = await createKey(worker, "laptop", ["backups"])
    const before = worker.backupObjects().length
    for (const name of ["a/b", "..", "", "with space"]) {
      expect((await failureOf(key, (client) => client.backup(name, bytesOf("x"))))._tag).toBe("ProxyError")
    }
    const raw = await Effect.runPromise(
      HttpClientRequest.post(`${worker.url}/api/backups/with%20space`).pipe(
        HttpClientRequest.setHeaders({ authorization: `Bearer ${key}`, "x-snapshot-size": "1" }),
        HttpClientRequest.bodyUint8Array(bytesOf("x"), "application/octet-stream"),
        HttpClient.execute,
        Effect.provide(FetchHttpClient.layer),
      ),
    )
    expect(raw.status).toBe(400)
    expect(worker.backupObjects()).toHaveLength(before)
  })

  test("a body longer or shorter than its declared size is refused", async () => {
    const key = await createKey(worker, "laptop", ["backups"])
    const longer = clientOf(worker, { key }).pipe(
      Effect.flatMap((client) =>
        client.backups.upload({
          params: { name: "liar" },
          headers: { "x-snapshot-size": 1 },
          payload: Stream.make(bytesOf("longer")),
        }),
      ),
    )
    const shorter = clientOf(worker, { key }).pipe(
      Effect.flatMap((client) =>
        client.backups.upload({
          params: { name: "liar" },
          headers: { "x-snapshot-size": 10 },
          payload: Stream.make(bytesOf("short")),
        }),
      ),
    )
    expect(await outcome(longer)).toBe("ProxyError")
    expect(await outcome(shorter)).toBe("ProxyError")
    expect(Array.filter(worker.backupObjects(), (objectKey) => String.includes("/liar/")(objectKey))).toEqual([])
  })

  test("a key without the backups scope gets Forbidden, and a backups key can't push", async () => {
    const pusher = await createKey(worker, "pusher", ["push"])
    const backups = await createKey(worker, "backups-only", ["backups"])
    expect((await failureOf(pusher, (client) => client.backup("x", bytesOf("x"))))._tag).toBe("Forbidden")
    expect((await failureOf(pusher, (client) => client.listBackups))._tag).toBe("Forbidden")
    expect((await failureOf(backups, (client) => client.notify("hi")))._tag).toBe("Forbidden")
  })

  test("a backup is recorded in Lake as backup.uploaded, by the calling key's name, without its content", async () => {
    const key = await createKey(worker, "recorder", ["backups"])
    fakeLake.received = []
    const snapshot = await withClient(key, (client) => client.backup("db", bytesOf("private")))
    await worker.settled()
    expect(Array.map(fakeLake.received, ({ event }) => event)).toEqual([
      {
        source: "proxy",
        type: "backup.uploaded",
        occurred_at: expect.any(Number),
        subject: "recorder",
        data: { name: "db", id: snapshot.id, size: 7 },
      },
    ])
  })
})

describe("over the rate limit", () => {
  let limited: TestWorker

  beforeAll(() => {
    limited = startWorker({ withinRateLimit: false })
  })

  afterAll(() => limited.stop())

  test("a valid key gets 429 RateLimited", async () => {
    const key = await createKey(limited, "laptop", ["push"])
    expect(await outcome(checkPush(limited, { key }))).toBe("RateLimited")
  })

  test("backups have their own limit: over the upstream one, a backup still goes through", async () => {
    const backupsWorker = startWorker({ withinRateLimit: false, withinBackupsRateLimit: true })
    try {
      const key = await createKey(backupsWorker, "laptop", ["push", "backups"])
      const snapshot = await Effect.runPromise(
        ProxyClient.use((client) => client.backup("db", new Uint8Array([1]))).pipe(
          Effect.provide(ProxyClient.layer({ url: backupsWorker.url, apiKey: key })),
        ),
      )
      expect(snapshot.size).toBe(1)
      expect(await outcome(checkPush(backupsWorker, { key }))).toBe("RateLimited")
    } finally {
      await backupsWorker.stop()
    }
  })

  test("over the backups limit, a backup gets 429 RateLimited", async () => {
    const key = await createKey(limited, "laptop", ["backups"])
    const listed = clientOf(limited, { key }).pipe(Effect.flatMap((client) => client.backups.list()))
    expect(await outcome(listed)).toBe("RateLimited")
  })

  test("a call without a valid key gets 401 and spends none of the limit", async () => {
    const before = limited.rateLimitCalls()
    expect(await outcome(checkPush(limited, { key: "pxy_not-a-key" }))).toBe("Unauthorized")
    expect(limited.rateLimitCalls()).toBe(before)
  })
})

import { CurrentApiKey } from "api-key-auth"
import { Clock, Context, Effect, Option, Schema, Stream } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { BackupName, type BackupSummary, EmptySnapshot, ProxyApi, ProxyError, type Snapshot, SnapshotId, SnapshotNotFound } from "../../client/api.ts"
import { Background, logCall, recordInLake } from "./calls.ts"

// An object in the backups bucket; `uploaded` in epoch milliseconds.
export interface StoredObject {
  readonly key: string
  readonly size: number
  readonly uploaded: number
}

// The backups bucket: R2 on the Worker, a map in the tests. Nothing here overwrites or deletes.
export class BackupBucket extends Context.Service<
  BackupBucket,
  {
    // `size` must be positive and the body's exact length. Returns the stored object, with R2's upload timestamp.
    readonly put: (key: string, body: Stream.Stream<Uint8Array, ProxyError>, size: number) => Effect.Effect<StoredObject, ProxyError>
    // Every object under `prefix`, however many pages that takes.
    readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<StoredObject>, ProxyError>
    readonly get: (key: string) => Effect.Effect<Option.Option<Stream.Stream<Uint8Array, ProxyError>>, ProxyError>
  }
>()("proxy/BackupBucket") {}

// A key's backups live under its name, so a key replaced by one of the same name keeps them.
const prefixOf = (keyName: string) => `backups/${encodeURIComponent(keyName)}/`

const objectKey = (keyName: string, name: string, id: string) => `${prefixOf(keyName)}${name}/${id}`

// The time as ISO 8601 without separators, so ids sort by time, then a suffix so two snapshots in one millisecond differ.
export const snapshotId = (now: number, suffix: string) => `${new Date(now).toISOString().replaceAll(/[-:.]/gu, "")}-${suffix}`

const randomSuffix = Effect.sync(() => crypto.randomUUID().slice(0, 8))

const isBackupName = Schema.is(BackupName)
const isSnapshotId = Schema.is(SnapshotId)

// The snapshot an object under `prefix` is, if its key is `<prefix><name>/<id>` with a valid name and snapshot id.
const snapshotOf = (prefix: string, object: StoredObject): Option.Option<Snapshot> => {
  const [name, id, ...rest] = object.key.slice(prefix.length).split("/")
  if (rest.length > 0 || name === undefined || id === undefined || !isBackupName(name) || !isSnapshotId(id)) {
    return Option.none()
  }
  return Option.some({ name, id, size: object.size, uploadedAt: object.uploaded })
}

const snapshotsOf = (prefix: string, objects: ReadonlyArray<StoredObject>) => objects.flatMap((object) => Option.toArray(snapshotOf(prefix, object)))

const newestFirst = (snapshots: ReadonlyArray<Snapshot>) => snapshots.toSorted((a, b) => b.id.localeCompare(a.id))

const firstSummary = (snapshot: Snapshot): BackupSummary => ({ name: snapshot.name, snapshots: 1, bytes: snapshot.size, latestAt: snapshot.uploadedAt })

const addSnapshot = (summary: BackupSummary, snapshot: Snapshot): BackupSummary => ({
  name: summary.name,
  snapshots: summary.snapshots + 1,
  bytes: summary.bytes + snapshot.size,
  latestAt: Math.max(summary.latestAt, snapshot.uploadedAt),
})

// One summary per backup name, by name.
export const summarize = (snapshots: ReadonlyArray<Snapshot>): ReadonlyArray<BackupSummary> => {
  const byName = new Map<string, BackupSummary>()
  for (const snapshot of snapshots) {
    const summary = Option.match(Option.fromUndefinedOr(byName.get(snapshot.name)), {
      onNone: () => firstSummary(snapshot),
      onSome: (earlier) => addSnapshot(earlier, snapshot),
    })
    byName.set(snapshot.name, summary)
  }
  return [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name))
}

// The body cut short, or longer than a snapshot may be.
const unreadableBody = new ProxyError({ message: "the snapshot's body could not be read whole" })

const callerName = Effect.map(Effect.service(CurrentApiKey), (key) => key.name)

export const backupsHandlers = HttpApiBuilder.group(ProxyApi, "backups", (handlers) =>
  Effect.gen(function* backupsHandlers() {
    const bucket = yield* BackupBucket
    const background = yield* Background

    const upload = Effect.fnUntraced(function* upload(name: string, size: number, body: Stream.Stream<Uint8Array, ProxyError>) {
      if (size === 0) {
        return yield* new EmptySnapshot({ name })
      }
      yield* logCall("POST /api/backups")
      const keyName = yield* callerName
      const now = yield* Clock.currentTimeMillis
      const id = snapshotId(now, yield* randomSuffix)
      const stored = yield* bucket.put(objectKey(keyName, name, id), body, size)
      yield* background.run(recordInLake({ type: "backup.uploaded", subject: keyName, data: { name, id, size: stored.size } }))
      return { name, id, size: stored.size, uploadedAt: stored.uploaded }
    })

    const list = Effect.gen(function* list() {
      const prefix = prefixOf(yield* callerName)
      return summarize(snapshotsOf(prefix, yield* bucket.list(prefix)))
    })

    const snapshots = Effect.fnUntraced(function* snapshots(name: string) {
      const prefix = prefixOf(yield* callerName)
      return newestFirst(snapshotsOf(prefix, yield* bucket.list(`${prefix}${name}/`)))
    })

    const download = Effect.fnUntraced(function* download(name: string, id: string) {
      yield* logCall("GET /api/backups/:name/:id")
      const body = yield* bucket.get(objectKey(yield* callerName, name, id))
      return yield* Effect.fromOption(body, () => new SnapshotNotFound({ name, id }))
    })

    return handlers
      .handle("upload", ({ params, headers, payload }) => upload(params.name, headers["x-snapshot-size"], Stream.mapError(payload, () => unreadableBody)))
      .handle("list", () => list)
      .handle("snapshots", ({ params }) => snapshots(params.name))
      .handle("download", ({ params }) => download(params.name, params.id))
  })
)

// `bun run pack:client`, the deploy's build step: packs proxy-client, with the PROXY_URL it is deployed for built in, into
// dist/assets/client, which the Worker serves. Consumers install it from there and need no PROXY_URL of their own.
// PROXY_URL comes from the environment only, which `bun run deploy` sets to the URL it deploys to, so the two never differ.

import { BunRuntime, BunServices } from "@effect/platform-bun"
import {
  type Cause,
  Duration,
  Effect,
  FileSystem,
  Path,
  type PlatformError,
  Redacted,
  Schema,
  type Scope,
} from "effect"
import { ChildProcess, type ChildProcessSpawner } from "effect/process"
import * as Credentials from "effect-lib/credentials"
import clientPackage from "../../client/package.json" with { type: "json" }
import { ProxyUrl } from "../credentials.ts"
import { version } from "../version.ts"

class PackFailed extends Schema.TaggedError<PackFailed, { readonly brand: unique symbol }>()("PackFailed", {
  exitCode: Schema.Int,
}) {}

type StageError = PlatformError.PlatformError | Schema.SchemaError
type StageServices = FileSystem.FileSystem | Path.Path | Scope.Scope

const urlModule = (encodedUrl: string) => `import { Option } from "effect"

// The Worker this copy of the client was built for, by \`bun run pack:client\`.
export const builtInUrl: Option.Option<string> = Option.some(${encodedUrl})
`

const stageClient = Effect.fn("packClient.stageClient")(function* stageClient(
  url: string,
): Effect.fn.Return<string, StageError, StageServices> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const staging = yield* fs.makeTempDirectoryScoped({ prefix: "proxy-client-" })
  const encodedUrl = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(url)
  const { name, ...rest } = clientPackage
  const manifest = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
    name,
    version,
    ...rest,
  })
  yield* fs.copy(path.join(import.meta.dir, "../../client"), staging)
  yield* fs.writeFileString(path.join(staging, "package.json"), `${manifest}\n`)
  yield* fs.writeFileString(path.join(staging, "url.ts"), urlModule(encodedUrl))
  return staging
})

// The client's files in a fresh directory, url.ts naming `url` and package.json carrying the root version, packed into
// `destination`, which it replaces.
export const packClient = Effect.fn("packClient.packClient")(function* packClient(
  url: string,
  destination: string,
): Effect.fn.Return<
  void,
  StageError | PackFailed | Cause.TimeoutError,
  StageServices | ChildProcessSpawner.ChildProcessSpawner
> {
  const fs = yield* FileSystem.FileSystem
  const staging = yield* stageClient(url)
  yield* fs.remove(destination, { recursive: true, force: true })
  const child = yield* ChildProcess.make("bun", ["pm", "pack", "--quiet", "--destination", destination], {
    cwd: staging,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
    forceKillAfter: Duration.seconds(5),
  })
  const exitCode = yield* child.exitCode.pipe(Effect.timeout(Duration.seconds(30)))
  if (exitCode !== 0) {
    return yield* new PackFailed({ exitCode })
  }
}, Effect.scoped)

const main = Effect.gen(function* main() {
  const path = yield* Path.Path
  const assetsDir = path.join(import.meta.dir, "../../dist/assets/client")
  const resolved = yield* ProxyUrl.resolve
  const url = Redacted.value(resolved)
  yield* packClient(url, assetsDir)
  yield* Effect.log(`proxy-client packed into ${assetsDir}, for ${url}`)
})

if (import.meta.main) {
  BunRuntime.runMain(main.pipe(Effect.provide([Credentials.envOnlyLayer, BunServices.layer])))
}

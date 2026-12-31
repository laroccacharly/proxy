// proxy-client as consumers install it: the tarball `bun run pack:client` builds, which the Worker serves.

import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Array, Effect, FileSystem, Order, Path, pipe, String } from "effect"
import { packClient } from "../src/deploy/pack-client.ts"
import { version } from "../src/version.ts"
import { projectRoot } from "./support.ts"

const runPlatform = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)))

test("the tarball holds the client, its api, the root version and the deployed URL, nothing else", async () => {
  const { entries, tarball } = await runPlatform(
    Effect.gen(function* packAndList() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const tempRoot = yield* fs.makeTempDirectory({ prefix: "proxy-client-" })
      const destination = path.join(tempRoot, "client")
      yield* packClient("https://proxy.example.com", destination)
      const files = yield* fs.readDirectory(destination)
      return { entries: files, tarball: path.join(destination, `proxy-client-${version}.tgz`) }
    }),
  )
  expect(entries).toEqual([`proxy-client-${version}.tgz`])

  const listed = await Bun.$`tar tzf ${tarball}`.text()
  const files = pipe(listed, String.trim, String.split("\n"), Array.sort(Order.String))
  expect(files).toEqual([
    "package/api.ts",
    "package/constants.ts",
    "package/index.ts",
    "package/package.json",
    "package/url.ts",
  ])
  expect(await Bun.$`tar xzOf ${tarball} package/package.json`.json()).toMatchObject({ name: "proxy-client", version })
  expect(await Bun.$`tar xzOf ${tarball} package/url.ts`.text()).toContain(`Option.some("https://proxy.example.com")`)
})

test("the client imports only effect, api-key-auth and its own files", async () => {
  const sources = await runPlatform(
    Effect.gen(function* readClientSources() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const clientDir = path.join(projectRoot, "client")
      return yield* Effect.forEach(
        ["api.ts", "constants.ts", "index.ts", "url.ts"],
        (file) => fs.readFileString(path.join(clientDir, file)),
        { concurrency: "unbounded" },
      )
    }),
  )
  const imported = Array.flatMap(sources, (source) =>
    Array.map([...String.matchAll(/from "([^"]+)"/gu)(source)], (match) => match[1]),
  )
  expect(
    Array.filter(imported, (specifier) => !/^(?:effect(?:\/.*)?|api-key-auth|\.\/[\w-]+\.ts)$/u.test(specifier ?? "")),
  ).toEqual([])
})

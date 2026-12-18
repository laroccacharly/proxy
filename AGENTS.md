# proxy

## Deployment and client releases

- Deploy with `bun run deploy` (`src/deploy/deploy.ts`). It runs `bun run pack:client` first to build `dist/assets/client/proxy-client-<version>.tgz` with `PROXY_URL` and the root `package.json` version built in, deploys the Worker with the current commit as `DEPLOY_VERSION`, and waits for `/health` to report it.
- Whenever anything under `client/` changes:
  - Bump `version` in `package.json` (the single source of truth — `client/package.json` has no `version` field and gets it during `pack:client`), so consumers install a new `proxy-client-<version>.tgz` URL rather than hitting a cached tarball.
  - Run `bun run release` before deploying to commit, create the `v<version>` git tag, and push `master` and the tag.
  - Run `bun run deploy` after `bun run release`, so the Worker's `DEPLOY_VERSION` matches the tagged commit and serves the new tarball at `<PROXY_URL>/client/proxy-client-<version>.tgz`.

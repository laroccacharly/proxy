// The largest snapshot the Worker takes, kept under Cloudflare's request body limit so the Worker, not Cloudflare, refuses.
export const MAX_SNAPSHOT_BYTES = 95 * 1024 * 1024

// The longest backup name, so a name and its snapshots' ids fit in an R2 key.
export const MAX_BACKUP_NAME_LENGTH = 128

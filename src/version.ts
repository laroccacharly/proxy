import packageJson from "../package.json" with { type: "json" }

// The `version` of package.json, shared by the CLI, the deploy and the packed proxy-client.
export const version: string = packageJson.version

import { resolve } from "node:path";
import process from "node:process";

import { buildWebsite, WEBSITE_BUILD_COMMAND } from "./createWebsiteConfig.js";

if (process.argv.length > 2)
  throw new Error(
    `Website publication supports one-shot builds. Use ${WEBSITE_BUILD_COMMAND} without additional arguments.`,
  );

await buildWebsite({
  repositoryDirectory: resolve(import.meta.dirname, "../.."),
});

import { defineConfig } from "vite";

import {
  createWebsiteDevelopmentConfig,
  WEBSITE_BUILD_COMMAND,
} from "./scripts/build/createWebsiteConfig.js";

export default defineConfig(({ command, mode }) => {
  if (command === "build")
    throw new Error(`Use ${WEBSITE_BUILD_COMMAND} for website publication.`);
  return createWebsiteDevelopmentConfig({
    mode,
    repositoryDirectory: import.meta.dirname,
  });
});

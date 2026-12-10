import { readFileSync } from "node:fs";

import { isRecord } from "../src/lib/guards.js";

const readInstalledChatVersion = (): string => {
  const manifest: unknown = JSON.parse(
    readFileSync(
      new URL("../node_modules/chat/package.json", import.meta.url),
      "utf-8"
    )
  );
  if (!isRecord(manifest) || typeof manifest.version !== "string") {
    throw new Error("Could not read the installed chat version");
  }
  return manifest.version;
};

export const installedChatIsAtLeast = (version: {
  major: number;
  minor: number;
}): boolean => {
  const [major = 0, minor = 0] = readInstalledChatVersion()
    .split(".")
    .map(Number);
  return (
    major > version.major || (major === version.major && minor >= version.minor)
  );
};

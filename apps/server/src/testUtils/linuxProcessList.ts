import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export const withLinuxProcessList = (executable: string | undefined) =>
  Effect.updateService(FileSystem.FileSystem, (fs) => ({
    ...fs,
    readDirectory: (dir, options) =>
      dir === "/proc"
        ? Effect.succeed(executable === undefined ? [] : ["42"])
        : fs.readDirectory(dir, options),
    readLink: (file) =>
      file === "/proc/42/exe" && executable !== undefined
        ? Effect.succeed(executable)
        : fs.readLink(file),
  }));

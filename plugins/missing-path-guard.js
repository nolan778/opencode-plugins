// OpenCode v1.19.6. Put this file in .opencode/plugins/ (one project)
// or ~/.config/opencode/plugins/ (all projects), then restart OpenCode.
// This checks metadata even outside the project, so a model can infer
// whether a path exists before approval. No contents are read or written.
import { stat } from "node:fs/promises"
import path from "node:path"

async function check(target) {
  // Leave Windows network, device and Unix-style absolute paths to OpenCode.
  if (process.platform === "win32" && /^[\\/]/.test(target)) return

  try {
    await stat(target)
  } catch (error) {
    // Preserve normal handling of permission and I/O errors.
    // An access denial or an I/O problem does not establish a missing file.
    // Return to the built-in tool and all its usual checks in those cases.
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return

    throw new Error(
      `[missing-path-guard] Path not found: ${JSON.stringify(target)}. ` +
      "Use glob in the project to locate the correct path before retrying.",
    )
  }
}

export const MissingPathGuard = async ({ directory }) => ({
  "tool.execute.before": async ({ tool }, { args }) => {
    if (tool === "read" || tool === "edit") {
      // Allow intentional file creation.
      // An empty oldString can create a file. Leave creation to OpenCode.
      if (
        tool === "edit" &&
        (typeof args?.oldString !== "string" || args.oldString === "")
      ) return

      const file = args?.filePath
      if (typeof file !== "string" || file === "") return
      // Preserve absolute paths including symlink/.. components as the tools do.
      if (path.isAbsolute(file)) return check(file)

      return check(
        tool === "read"
          ? path.resolve(directory, file)
          : path.join(directory, file)
      )
    }

    // Check patch updates and deletions, preserving additions.
    // Only the source of an update or deletion has to exist. Added files
    // and move destinations are allowed to be new. Ignore patch body lines.
    if (tool !== "apply_patch" || typeof args?.patchText !== "string") return

    const lines = args.patchText.trim().split(/\r?\n/)
    const start = lines.findIndex(line => line.trim() === "*** Begin Patch")
    const end = lines.findIndex(line => line.trim() === "*** End Patch")

    if (start < 0 || end <= start) return

    for (const line of lines.slice(start + 1, end)) {
      const source = /^\*\*\* (?:Update|Delete) File:(.*)$/
        .exec(line)?.[1].trim()

      if (source) await check(path.resolve(directory, source))
    }
  },
})

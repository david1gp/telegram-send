import type { FileHandle } from "node:fs/promises"
import { open } from "node:fs/promises"
import type { Result } from "#result"
import { createResult, createResultError } from "#result"

/** Reads at most the last `maxBytes` of a file as text, dropping a partial first line when truncated. */
async function timerFileTailText(file: string, maxBytes: number): Promise<Result<string>> {
  const op = "timerFileTailText"
  let handle: FileHandle | undefined
  try {
    handle = await open(file, "r")
    const { size } = await handle.stat()
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, size - length)
    const text = buffer.subarray(0, bytesRead).toString("utf8")
    if (size <= maxBytes) return createResult(text)
    const lineEnd = text.indexOf("\n")
    return createResult(lineEnd === -1 ? text : text.slice(lineEnd + 1))
  } catch (error) {
    return createResultError(op, error instanceof Error ? error.message : String(error))
  } finally {
    await handle?.close()
  }
}

export { timerFileTailText }

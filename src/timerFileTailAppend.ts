import type { FileHandle } from "node:fs/promises"
import { open } from "node:fs/promises"
import type { Result } from "#result"
import { createResult, createResultError } from "#result"

type TimerFileTailAppendOptions = Readonly<{
  maxBytes: number
  truncatedNotice?: (totalBytes: number, maxBytes: number) => string
}>

type TimerFileTailAppendResult = Readonly<{ totalBytes: number; truncated: boolean }>

const timerFileTailCopyChunkBytes = 1024 * 1024

/**
 * Streams the last `maxBytes` of `source` into `target` in fixed-size chunks, so the
 * file is never held in memory. A truncation notice, when given, is written first.
 */
async function timerFileTailAppend(
  target: FileHandle,
  source: string,
  options: TimerFileTailAppendOptions,
): Promise<Result<TimerFileTailAppendResult>> {
  const op = "timerFileTailAppend"
  let input: FileHandle | undefined
  try {
    input = await open(source, "r")
    const { size } = await input.stat()
    const truncated = size > options.maxBytes
    const start = truncated ? size - options.maxBytes : 0
    if (truncated && options.truncatedNotice) await target.write(options.truncatedNotice(size, options.maxBytes))
    const buffer = Buffer.alloc(timerFileTailCopyChunkBytes)
    let position = start
    while (position < size) {
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.byteLength, size - position), position)
      if (bytesRead === 0) break
      await target.write(buffer, 0, bytesRead)
      position += bytesRead
    }
    return createResult({ totalBytes: size, truncated })
  } catch (error) {
    return createResultError(op, error instanceof Error ? error.message : String(error))
  } finally {
    await input?.close()
  }
}

export type { TimerFileTailAppendOptions, TimerFileTailAppendResult }
export { timerFileTailAppend }

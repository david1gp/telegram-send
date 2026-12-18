import { spawn } from "node:child_process"
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, open, rename, rm, stat } from "node:fs/promises"
import { homedir, hostname, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { Result } from "#result"
import { createResult, createResultError } from "#result"
import { telegramDocumentSend } from "./telegramDocumentSend.js"
import { telegramMessageSend } from "./telegramMessageSend.js"
import type { TelegramSendRuntimeOptions } from "./telegramSendRuntimeOptions.js"
import { telegramTimerSummaryParse } from "./telegramTimerSummaryParse.js"
import { telegramTimerSummaryRender } from "./telegramTimerSummaryRender.js"
import { timerFileTailAppend } from "./timerFileTailAppend.js"
import { timerFileTailText } from "./timerFileTailText.js"
import type { TimerUpdateMarkerScan } from "./timerUpdateMarkerScanNext.js"
import { timerUpdateMarkerScanNext } from "./timerUpdateMarkerScanNext.js"

const defaultMaxLogFileBytes = 200_000
const defaultMaxDocumentBytes = 45 * 1024 * 1024
const defaultMaxCaptureBytes = 16 * 1024 * 1024
const summaryTailBytes = 1024 * 1024
const fallbackTailBytes = 64 * 1024
const maxSnapshots = 10
const timerFailureReasonPattern = /fatal:|ERROR:|error:|cannot |not possible|refus|denied|mismatch|invalid/i
const timerFailureReasonMaxLength = 160
const timerFailureReasonMaxLines = 3
const timerFailureDetailMaxLength = 400
const timerFailureTextMaxLength = 300
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional, strips terminal ANSI escape sequences
const timerAnsiEscapePattern = /\x1B\[[0-9;?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional, sanitizes control characters from output
const timerControlCharacterPattern = /[\u0000-\b\v\f\u000E-\u001F\u007F]/g

type TimerCommandExit = Readonly<{ code: number; signal?: string }>

type TelegramTimerOutput = Readonly<{
  write: (text: string) => void
}>

type TelegramTimerRunOptions = TelegramSendRuntimeOptions &
  Readonly<{
    command: readonly string[]
    logFile?: string
    maxCaptureBytes?: number
    maxDocumentBytes?: number
    maxLogFileBytes?: number
    name: string
    now?: () => Date
    stderr?: TelegramTimerOutput
    stdout?: TelegramTimerOutput
    unit?: string
  }>

type TelegramTimerRunResult = Readonly<{
  exitCode: number
  lastLogFile: string
  notificationAttempted: boolean
  notified: boolean
  processingError?: string
}>

type TimerCapture = Readonly<{
  drained: () => Promise<void>
  file: string
  finish: () => Promise<string | undefined>
  write: (chunk: Uint8Array) => boolean
}>

type TimerCommandRunResult = Readonly<{
  captureError?: string
  code: number
  signal?: string
  updateApplied: boolean
}>

type TimerRunInput = Readonly<{
  env: Readonly<Record<string, string | undefined>>
  now: () => Date
  options: TelegramTimerRunOptions
  run: TimerCommandRunResult
  started: Date
  stderr: TelegramTimerOutput
  stderrFile: string
  stdout: TelegramTimerOutput
  stdoutFile: string
  workDirectory: string
}>

type TimerRunProgress = {
  durationSeconds?: number
  lastLogFile: string
  logWritten: boolean
  notificationAttempted: boolean
  notified: boolean
  rotated: boolean
}

type TimerNotification = Readonly<{
  htmlCaption: string
  htmlHeader: string
  notificationAttempted: boolean
  plainCaption: string
  plainHeader: string
}>

function timerOutputResolve(
  output: TelegramTimerOutput | undefined,
  fallback: NodeJS.WriteStream,
): TelegramTimerOutput {
  return output ?? fallback
}

function timerErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function timerCommandQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value
  return `'${value.replaceAll("'", "'\\''")}'`
}

function timerCommandDisplay(command: readonly string[]): string {
  return command.map(timerCommandQuote).join(" ")
}

function timerHtmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function timerSafeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_")
}

function timerCaptionSelect(caption: string, header: string): string {
  if (caption.length <= 1024) return caption
  if (header.length <= 1024) return header
  return "Timer report"
}

function timerSummaryFind(
  stdout: string,
  exitCode: number,
): Readonly<{ details: readonly string[]; text: string; repositorySummary: boolean; allCountsZero: boolean }> {
  if (exitCode === 3) {
    const text =
      stdout
        .split(/\r?\n/)
        .map((line) => line.match(/^== summary:\s*(.*)$/)?.[1])
        .find(Boolean) ?? ""
    return { details: [], text, repositorySummary: false, allCountsZero: false }
  }
  if (exitCode !== 0) return { details: [], text: "", repositorySummary: false, allCountsZero: false }
  const lines = stdout.split(/\r?\n/)
  const classifiedPackageNames = new Set<string>()
  const packageUpdates: string[] = []
  const updatedPackageNames = new Set<string>()
  for (const line of lines) {
    const update = line.match(/^\s*-\s+([^:]+):\s*(\S+)\s*->\s*(\S+),\s*(.+?)\s*$/)
    if (!update?.[1] || !update[2] || !update[3] || !update[4]) continue
    const packageName = update[1].trim()
    classifiedPackageNames.add(packageName)
    if (update[2] === update[3] || updatedPackageNames.has(packageName)) continue
    updatedPackageNames.add(packageName)
    packageUpdates.push(`- ${packageName}: ${update[2]} -> ${update[3]}, ${update[4]}`)
  }
  if (packageUpdates.length > 0) {
    const packageCount = packageUpdates.length
    return {
      details: packageUpdates,
      text: `${packageCount} package${packageCount === 1 ? "" : "s"} updated`,
      repositorySummary: false,
      allCountsZero: false,
    }
  }
  const repositorySummaryLine = lines.find((line) =>
    /^== summary:\s*created=\d+\s+updated=\d+\s+unchanged=\d+\s*$/.test(line),
  )
  if (repositorySummaryLine) {
    const counts = repositorySummaryLine.match(/created=(\d+)\s+updated=(\d+)\s+unchanged=(\d+)/)
    if (counts?.[1] && counts[2] && counts[3]) {
      const createdCount = Number(counts[1])
      const updatedCount = Number(counts[2])
      const unchangedCount = Number(counts[3])
      const categoryDetails: string[] = []
      for (const category of ["created", "updated", "unchanged"] as const) {
        const count = category === "created" ? createdCount : category === "updated" ? updatedCount : unchangedCount
        if (count === 0) continue
        const listLine = lines.find((line) => line.startsWith(`${category}:`))
        const names =
          listLine
            ?.slice(category.length + 1)
            .trim()
            .split(/\s+/)
            .filter(Boolean) ?? []
        if (category === "updated" && names.length > 0) {
          categoryDetails.push(`* ${count} updated: ${names.join(", ")}`)
          continue
        }
        if (category === "created" && names.length > 0) {
          categoryDetails.push(`* ${count} created: ${names.join(", ")}`)
          continue
        }
        categoryDetails.push(`* ${count} ${category}`)
      }
      return {
        details: categoryDetails,
        text: "",
        repositorySummary: true,
        allCountsZero: createdCount === 0 && updatedCount === 0 && unchangedCount === 0,
      }
    }
  }
  const logsCleanupLine = lines.find((line) => /^== summary:\s*deleted=\d+\s+trimmed=\d+\s+pruned_inv=\d+/.test(line))
  if (logsCleanupLine) {
    const counts = logsCleanupLine.match(/deleted=(\d+)\s+trimmed=(\d+)\s+pruned_inv=(\d+)/)
    if (counts?.[1] && counts[2] && counts[3]) {
      const deletedCount = Number(counts[1])
      const trimmedCount = Number(counts[2])
      const prunedCount = Number(counts[3])
      const categoryDetails: string[] = []
      for (const category of ["deleted", "trimmed", "pruned_inv"] as const) {
        const count = category === "deleted" ? deletedCount : category === "trimmed" ? trimmedCount : prunedCount
        if (count === 0) continue
        const listLine = lines.find((line) => line.startsWith(`${category}:`))
        const names =
          listLine
            ?.slice(category.length + 1)
            .trim()
            .split(/\s+/)
            .filter(Boolean) ?? []
        if (names.length > 0) {
          categoryDetails.push(`* ${count} ${category}: ${names.join(", ")}`)
          continue
        }
        categoryDetails.push(`* ${count} ${category}`)
      }
      return {
        details: categoryDetails,
        text: "",
        repositorySummary: true,
        allCountsZero: deletedCount === 0 && trimmedCount === 0 && prunedCount === 0,
      }
    }
  }
  for (const line of lines) {
    const classified = line.match(/^\s*-\s+([^:]+):\s*\S+\s*->\s*\S+,\s*.+?\s*$/)
    if (classified?.[1] && classifiedPackageNames.has(classified[1].trim())) continue
    const update = line.match(/^\s*-\s+[^:]+:\s*(.* -> .*)\s*$/)
    if (update?.[1]) return { details: [], text: update[1], repositorySummary: false, allCountsZero: false }
    const state = line.match(/^\s*-\s+[^:]+:\s*((?:updated|unchanged)(?: \(.*\))?)\s*$/)
    if (state?.[1]) return { details: [], text: state[1], repositorySummary: false, allCountsZero: false }
    const summary = line.match(/^== summary:\s*(.*)$/)
    if (summary?.[1]) return { details: [], text: summary[1], repositorySummary: false, allCountsZero: false }
  }
  return { details: [], text: "", repositorySummary: false, allCountsZero: false }
}

function timerOutputLineClean(line: string): string {
  return line
    .replace(/^\[[^\]]*\] /, "")
    .replace(timerAnsiEscapePattern, "")
    .replace(timerControlCharacterPattern, "")
    .replace(/\s+/g, " ")
    .trim()
}

function timerOutputLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map(timerOutputLineClean)
    .filter((line) => line.length > 0)
}

function timerFailureReasonCompact(reason: string | undefined): string | undefined {
  const line =
    timerOutputLines(reason ?? "").find((entry) => timerFailureReasonPattern.test(entry)) ??
    timerOutputLines(reason ?? "")[0]
  return line?.slice(0, timerFailureReasonMaxLength) || undefined
}

function timerFailureStatusText(exit: TimerCommandExit): string {
  if (exit.signal) return `killed by ${exit.signal} (exit code ${exit.code})`
  return `exit code ${exit.code}`
}

function timerFailureDetailSelect(stdoutText: string, stderrText: string): string | undefined {
  const stderrLines = timerOutputLines(stderrText)
  const lines = stderrLines.length > 0 ? stderrLines : timerOutputLines(stdoutText)
  if (lines.length === 0) return undefined
  return lines
    .slice(-timerFailureReasonMaxLines)
    .map((line) => line.slice(0, timerFailureReasonMaxLength))
    .join("; ")
    .slice(0, timerFailureDetailMaxLength)
}

function timerFailureFind(
  stdoutText: string,
  stderrText: string,
  exit: TimerCommandExit,
): Readonly<{ details: readonly string[]; text: string }> {
  const status = timerFailureStatusText(exit)
  const structured = telegramTimerSummaryParse(stdoutText)
  const reasons: string[] = []
  for (const item of structured?.items ?? []) {
    const failed = item.name?.match(/^(.*) \(failed(?:: (.*))?\)$/)
    if (!failed?.[1]) continue
    const reason = timerFailureReasonCompact(failed[2])
    reasons.push(reason ? `${failed[1]}: ${reason}` : failed[1])
  }
  if (reasons.length > 0) {
    const body = `failed: ${reasons.join("; ")}`.slice(0, timerFailureTextMaxLength)
    return { details: reasons, text: `${body} (${status})` }
  }
  const lines = timerOutputLines(`${stderrText}\n${stdoutText}`)
  const names =
    lines
      .find((line) => line.startsWith("== failed:"))
      ?.slice("== failed:".length)
      .trim() ?? ""
  const keyword = lines.filter((line) => timerFailureReasonPattern.test(line)).at(-1)
  const why = keyword?.slice(0, timerFailureReasonMaxLength) ?? timerFailureDetailSelect(stdoutText, stderrText)
  const detail = [why, status].filter(Boolean).join("; ")
  return { details: names ? [names] : [], text: `failed${names ? `: ${names}` : ""} (${detail})` }
}

function timerDateFormat(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? "+" : "-"
  const hours = pad(Math.floor(Math.abs(offset) / 60))
  const minutes = pad(Math.abs(offset) % 60)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${sign}${hours}${minutes}`
}

function timerHostName(env: Readonly<Record<string, string | undefined>>): string {
  return env.TG_TIMER_HOST || env.HOSTNAME || hostname()
}

function timerDurationSeconds(started: Date, ended: Date): number {
  return Math.max(0, Math.floor((ended.getTime() - started.getTime()) / 1000))
}

/** Writes captured output to a file as it arrives, so no capture is ever held in memory. */
function timerCaptureCreate(file: string): TimerCapture {
  const stream = createWriteStream(file)
  const finished = new Promise<void>((resolve, reject) => {
    stream.on("finish", () => resolve())
    stream.on("error", reject)
  })
  finished.catch(() => undefined)
  return {
    drained: () => new Promise<void>((resolve) => stream.once("drain", () => resolve())),
    file,
    finish: async () => {
      stream.end()
      return finished.then(
        () => undefined,
        (error: unknown) => timerErrorMessage(error),
      )
    },
    write: (chunk) => stream.write(chunk),
  }
}

async function timerCommandRun(
  command: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  stdoutCapture: TimerCapture,
  stderrCapture: TimerCapture,
  stdout: TelegramTimerOutput,
  stderr: TelegramTimerOutput,
): Promise<TimerCommandRunResult> {
  const [executable, ...arguments_] = command
  if (!executable) return { code: 2, updateApplied: false }

  const child = spawn(executable, arguments_, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const stdoutDecoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  let marker: TimerUpdateMarkerScan = { matched: false, overflow: false, partial: "" }
  // Pause the child while a capture file is behind, so output never queues in memory.
  child.stdout.on("data", (chunk: Uint8Array) => {
    if (!stdoutCapture.write(chunk)) {
      child.stdout.pause()
      void stdoutCapture.drained().then(() => child.stdout.resume())
    }
    const text = stdoutDecoder.decode(chunk, { stream: true })
    marker = timerUpdateMarkerScanNext(marker, text)
    stdout.write(text)
  })
  child.stderr.on("data", (chunk: Uint8Array) => {
    if (!stderrCapture.write(chunk)) {
      child.stderr.pause()
      void stderrCapture.drained().then(() => child.stderr.resume())
    }
    stderr.write(stderrDecoder.decode(chunk, { stream: true }))
  })

  const result = await new Promise<Readonly<{ code: number; signal?: string; error?: string }>>((resolve) => {
    child.once("error", (error: Error) => resolve({ code: 127, error: error.message }))
    child.once("close", (code, signal) => {
      if (code !== null) {
        resolve({ code })
        return
      }
      resolve({ code: 128, signal: signal ?? undefined })
    })
  })
  const finalStdout = stdoutDecoder.decode()
  if (finalStdout) {
    marker = timerUpdateMarkerScanNext(marker, finalStdout)
    stdout.write(finalStdout)
  }
  marker = timerUpdateMarkerScanNext(marker, "\n")
  const finalStderr = stderrDecoder.decode()
  if (finalStderr) stderr.write(finalStderr)
  if (result.error) {
    const spawnMessage = `tg-timer: command failed to start: ${result.error}\n`
    stderrCapture.write(Buffer.from(spawnMessage))
    stderr.write(spawnMessage)
  }
  const captureErrors = await Promise.all([stdoutCapture.finish(), stderrCapture.finish()])
  const captureError = captureErrors.find(Boolean)
  const updateApplied = marker.matched
  if (result.signal) return { code: result.code, signal: result.signal, updateApplied, captureError }
  return { code: result.code, updateApplied, captureError }
}

async function timerSnapshotsRotate(lastLogFile: string): Promise<void> {
  for (let index = maxSnapshots - 1; index >= 1; index -= 1) {
    const source = index === 1 ? lastLogFile : `${lastLogFile}.${index - 1}`
    const destination = `${lastLogFile}.${index}`
    try {
      await rename(source, destination)
    } catch {
      // A missing snapshot is expected on the first few invocations.
    }
  }
}

function timerRunStatus(exitCode: number): Readonly<{ result: string; status: string }> {
  if (exitCode === 0) return { result: "ok", status: "✅" }
  if (exitCode === 3) return { result: "needs attention", status: "⚠️" }
  return { result: "failed", status: "❌" }
}

function timerNotificationRender(
  input: Readonly<{
    exit: TimerCommandExit
    duration: number
    name: string
    prefix: string
    stderrText: string
    stdoutText: string
    updateApplied: boolean
  }>,
): TimerNotification {
  const exitCode = input.exit.code
  const summary = timerSummaryFind(input.stdoutText, exitCode)
  const structuredSummary = telegramTimerSummaryParse(input.stdoutText)
  const structuredReport = structuredSummary ? telegramTimerSummaryRender(structuredSummary) : undefined
  const { result, status } = timerRunStatus(exitCode)
  const { duration, name, prefix } = input
  const failureStatus = timerFailureStatusText(input.exit)
  const structuredFailureStatus = exitCode === 0 ? "" : ` (${timerHtmlEscape(failureStatus)})`
  const structuredFailureStatusText = exitCode === 0 ? "" : ` (${failureStatus})`
  const failure =
    exitCode === 0 || exitCode === 3
      ? { details: [], text: "" }
      : timerFailureFind(input.stdoutText, input.stderrText, input.exit)
  const failureHeader = failure.text
    ? `${prefix}<b>${timerHtmlEscape(name)}</b>: ${timerHtmlEscape(failure.text)} in ${duration}s ${status}`
    : `${prefix}<b>${timerHtmlEscape(name)}</b>: ${result} in ${duration}s ${status}`
  const failurePlainHeader = failure.text
    ? `${prefix}${name}: ${failure.text} in ${duration}s ${status}`
    : `${prefix}${name}: ${result} in ${duration}s ${status}`
  const htmlHeader =
    exitCode === 3
      ? `${prefix}<b>${timerHtmlEscape(name)}</b>: ${result}${summary.text ? `: ${timerHtmlEscape(summary.text)}` : ""} in ${duration}s ${status}`
      : structuredReport
        ? `${prefix}<b>${timerHtmlEscape(name)}</b>: <b>${structuredReport.titleHtml}</b>${structuredFailureStatus} in ${duration}s ${status}`
        : summary.repositorySummary
          ? `${prefix}<b>${timerHtmlEscape(name)}</b>: in ${duration}s ${status}`
          : summary.text
            ? `${prefix}<b>${timerHtmlEscape(name)}</b>: ${timerHtmlEscape(summary.text)} in ${duration}s ${status}`
            : failureHeader
  const plainHeader =
    exitCode === 3
      ? `${prefix}${name}: ${result}${summary.text ? `: ${summary.text}` : ""} in ${duration}s ${status}`
      : structuredReport
        ? `${prefix}${name}: ${structuredReport.title}${structuredFailureStatusText} in ${duration}s ${status}`
        : summary.repositorySummary
          ? `${prefix}${name}: in ${duration}s ${status}`
          : summary.text
            ? `${prefix}${name}: ${summary.text} in ${duration}s ${status}`
            : failurePlainHeader
  const detailLines = [...summary.details, ...failure.details]
  const htmlDetails = structuredReport?.detailsHtml ?? detailLines.map((line) => timerHtmlEscape(line)).join("\n")
  const plainDetails = structuredReport?.detailsText ?? detailLines.join("\n")
  const notificationAttempted = exitCode !== 0 || (input.updateApplied && !summary.allCountsZero)
  return {
    htmlCaption: `${htmlHeader}${htmlDetails ? `\n${htmlDetails}` : ""}`,
    htmlHeader,
    notificationAttempted,
    plainCaption: `${plainHeader}${plainDetails ? `\n${plainDetails}` : ""}`,
    plainHeader,
  }
}

function timerLogHeaderRender(
  input: Readonly<{
    env: Readonly<Record<string, string | undefined>>
    options: TelegramTimerRunOptions
    started: Date
  }>,
  durationSeconds: number | "unknown",
  exitCode: number,
): string {
  return [
    `job: ${input.options.name}`,
    `host: ${timerHostName(input.env)}`,
    `unit: ${input.options.unit ?? "not supplied"}`,
    `command: ${timerCommandDisplay(input.options.command)}`,
    `started: ${timerDateFormat(input.started)}`,
    `duration: ${durationSeconds}s`,
    `exit: ${exitCode}`,
    ...(input.options.logFile ? [`log-file: ${input.options.logFile}`] : []),
    "",
  ].join("\n")
}

async function timerLastLogFileResolve(input: TimerRunInput): Promise<string> {
  const home = input.env.HOME ?? homedir()
  const lastLogDirectory = join(input.env.XDG_CONFIG_HOME || join(home, ".config"), "timers", "logs")
  await mkdir(lastLogDirectory, { recursive: true })
  return join(lastLogDirectory, `${timerSafeName(input.options.name)}.last.log`)
}

async function timerLastLogRotateOnce(lastLogFile: string, progress: TimerRunProgress): Promise<void> {
  if (progress.rotated) return
  progress.rotated = true
  await timerSnapshotsRotate(lastLogFile)
}

/** Writes the bounded notification document: each captured stream keeps only its last bytes. */
async function timerDocumentWrite(input: TimerRunInput, documentFile: string): Promise<Result<string>> {
  const op = "timerDocumentWrite"
  const maxCaptureBytes = input.options.maxCaptureBytes ?? defaultMaxCaptureBytes
  const maxLogFileBytes = input.options.maxLogFileBytes ?? defaultMaxLogFileBytes
  const maxDocumentBytes = input.options.maxDocumentBytes ?? defaultMaxDocumentBytes
  const handle = await open(documentFile, "w")
  try {
    await handle.write("=== stdout ===\n")
    const stdoutCopy = await timerFileTailAppend(handle, input.stdoutFile, {
      maxBytes: maxCaptureBytes,
      truncatedNotice: (total, max) => `(stdout is ${total} bytes - showing the last ${max} bytes)\n`,
    })
    if (!stdoutCopy.success) await handle.write(`(not readable: ${stdoutCopy.errorMessage})\n`)
    await handle.write("\n=== stderr ===\n")
    const stderrCopy = await timerFileTailAppend(handle, input.stderrFile, {
      maxBytes: maxCaptureBytes,
      truncatedNotice: (total, max) => `(stderr is ${total} bytes - showing the last ${max} bytes)\n`,
    })
    if (!stderrCopy.success) await handle.write(`(not readable: ${stderrCopy.errorMessage})\n`)
    if (input.options.logFile) {
      await handle.write(`\n=== log-file ${input.options.logFile} ===\n`)
      const logCopy = await timerFileTailAppend(handle, input.options.logFile, {
        maxBytes: maxLogFileBytes,
        truncatedNotice: (total, max) => `(log file is ${total} bytes - showing the last ${max} bytes)\n`,
      })
      if (!logCopy.success) await handle.write("(not readable)\n")
    }
  } finally {
    await handle.close()
  }

  const { size: documentSize } = await stat(documentFile)
  if (documentSize <= maxDocumentBytes) return createResult(documentFile)

  const notice = Buffer.from(`(document exceeded ${maxDocumentBytes} bytes - showing the last bytes)\n\n`)
  const tailFile = `${documentFile}.tail`
  const tailHandle = await open(tailFile, "w")
  try {
    await tailHandle.write(notice.subarray(0, maxDocumentBytes))
    const tailBytes = Math.max(0, maxDocumentBytes - notice.byteLength)
    const tail = await timerFileTailAppend(tailHandle, documentFile, { maxBytes: tailBytes })
    if (!tail.success) return createResultError(op, tail.errorMessage)
  } finally {
    await tailHandle.close()
  }
  await rename(tailFile, documentFile)
  return createResult(documentFile)
}

/** Writes the full last-run log: a header, then the bounded notification document. */
async function timerLastLogWrite(input: TimerRunInput, documentFile: string, progress: TimerRunProgress) {
  const op = "timerLastLogWrite"
  const lastLogFile = await timerLastLogFileResolve(input)
  await timerLastLogRotateOnce(lastLogFile, progress)
  progress.lastLogFile = lastLogFile
  const header = timerLogHeaderRender(input, progress.durationSeconds ?? "unknown", input.run.code)
  const handle = await open(lastLogFile, "w")
  try {
    await handle.write(header)
    const copied = await timerFileTailAppend(handle, documentFile, { maxBytes: Number.MAX_SAFE_INTEGER })
    if (!copied.success) return createResultError(op, copied.errorMessage)
  } finally {
    await handle.close()
  }
  progress.logWritten = true
  return createResult(lastLogFile)
}

/** Last resort when output processing fails: keep the header, exit code, reason, and output tails. */
async function timerLastLogFallbackWrite(input: TimerRunInput, progress: TimerRunProgress, reason: string) {
  try {
    const lastLogFile = await timerLastLogFileResolve(input)
    await timerLastLogRotateOnce(lastLogFile, progress)
    const header = timerLogHeaderRender(input, progress.durationSeconds ?? "unknown", input.run.code)
    const handle = await open(lastLogFile, "w")
    try {
      await handle.write(`${header}note: tg-timer could not finish processing the output: ${reason}\n\n`)
      for (const [label, file] of [
        ["stdout", input.stdoutFile],
        ["stderr", input.stderrFile],
      ] as const) {
        const tail = await timerFileTailText(file, fallbackTailBytes)
        const body = tail.success ? tail.data : `(not readable: ${tail.errorMessage})`
        await handle.write(`=== ${label} (last ${fallbackTailBytes} bytes) ===\n${body}\n`)
      }
    } finally {
      await handle.close()
    }
    progress.lastLogFile = lastLogFile
    progress.logWritten = true
    return lastLogFile
  } catch {
    return ""
  }
}

async function timerNotificationSend(
  input: TimerRunInput,
  notification: TimerNotification,
  documentFile: string,
): Promise<boolean> {
  const { env, options, stderr, run } = input
  const exitCode = run.code
  const telegramOptions = {
    configuration: options.configuration,
    env: options.env,
    envFile: options.envFile,
    fetch: options.fetch,
    signal: options.signal,
  }
  if (exitCode === 0) {
    const messageResult = await telegramMessageSend({
      ...telegramOptions,
      alert: false,
      html: true,
      message: timerCaptionSelect(notification.htmlCaption, notification.htmlHeader),
    })
    if (messageResult.success) {
      stderr.write("tg-timer: Telegram message sent\n")
      return true
    }
    stderr.write(`tg-timer: HTML message failed: ${messageResult.errorMessage}; retrying as plain text\n`)
    const plainMessageResult = await telegramMessageSend({
      ...telegramOptions,
      alert: false,
      message: timerCaptionSelect(notification.plainCaption, notification.plainHeader),
    })
    if (plainMessageResult.success) {
      stderr.write("tg-timer: Telegram message sent (plain text)\n")
      return true
    }
    stderr.write(`tg-timer: Telegram message send failed entirely: ${plainMessageResult.errorMessage}\n`)
    return false
  }
  if (env.TG_TIMER_DEBUG === "1") stderr.write(`tg-timer: document=${documentFile}\n`)
  const htmlResult = await telegramDocumentSend({
    ...telegramOptions,
    alert: true,
    caption: timerCaptionSelect(notification.htmlCaption, notification.htmlHeader),
    file: documentFile,
    html: true,
  })
  if (htmlResult.success) {
    stderr.write("tg-timer: Telegram document uploaded\n")
    return true
  }
  stderr.write(`tg-timer: HTML document caption failed: ${htmlResult.errorMessage}; retrying as plain text\n`)
  const plainResult = await telegramDocumentSend({
    ...telegramOptions,
    alert: true,
    caption: timerCaptionSelect(notification.plainCaption, notification.plainHeader),
    file: documentFile,
  })
  if (plainResult.success) {
    stderr.write("tg-timer: Telegram document uploaded (plain caption)\n")
    return true
  }
  stderr.write(`tg-timer: Telegram document upload failed entirely: ${plainResult.errorMessage}\n`)
  return false
}

/** Builds the artifacts, then notifies. Returns a Result so callers can fall back to the last-log note. */
async function timerRunProcess(input: TimerRunInput, progress: TimerRunProgress): Promise<Result<void>> {
  const op = "timerRunProcess"
  const { env, options, stderr, run } = input
  progress.durationSeconds = timerDurationSeconds(input.started, input.now())

  const stdoutTail = await timerFileTailText(input.stdoutFile, summaryTailBytes)
  if (!stdoutTail.success) return createResultError(op, stdoutTail.errorMessage)
  const stderrTail = await timerFileTailText(input.stderrFile, summaryTailBytes)
  if (!stderrTail.success) return createResultError(op, stderrTail.errorMessage)

  const notification = timerNotificationRender({
    duration: progress.durationSeconds,
    exit: run.signal ? { code: run.code, signal: run.signal } : { code: run.code },
    name: options.name,
    prefix: env.TG_TIMER_PREFIX ?? "",
    stderrText: stderrTail.data,
    stdoutText: stdoutTail.data,
    updateApplied: run.updateApplied,
  })

  const documentFile = await timerDocumentWrite(
    input,
    join(input.workDirectory, `${timerSafeName(options.name)}-logs.txt`),
  )
  if (!documentFile.success) return createResultError(op, documentFile.errorMessage)
  const lastLog = await timerLastLogWrite(input, documentFile.data, progress)
  if (!lastLog.success) return createResultError(op, lastLog.errorMessage)
  stderr.write(`tg-timer: last run log: ${lastLog.data}\n`)

  if (env.TG_TIMER_DEBUG === "1") {
    stderr.write(
      `tg-timer: captured stdout tail=${stdoutTail.data.length} chars stderr tail=${stderrTail.data.length} chars\n`,
    )
    stderr.write(`tg-timer: summary:\n${notification.plainCaption}\n`)
  }
  if (!notification.notificationAttempted) {
    if (env.TG_TIMER_DEBUG === "1") stderr.write("tg-timer: skipping Telegram (success without UPDATE_APPLIED=1)\n")
    return createResult(undefined)
  }

  progress.notificationAttempted = true
  progress.notified = await timerNotificationSend(input, notification, documentFile.data)
  return createResult(undefined)
}

/**
 * Runs after the child has exited. Never throws: if output processing fails, the last-run
 * log still gets a header, exit code, and tails, and a failure notice is sent when one was due.
 */
async function timerRunFinish(input: TimerRunInput): Promise<TimerRunProgress & { processingError?: string }> {
  const progress: TimerRunProgress = {
    lastLogFile: "",
    logWritten: false,
    notificationAttempted: false,
    notified: false,
    rotated: false,
  }
  let processingError: string | undefined
  try {
    const processed = await timerRunProcess(input, progress)
    if (!processed.success) processingError = processed.errorMessage
  } catch (error) {
    processingError = timerErrorMessage(error)
  }
  if (!processingError) return progress

  input.stderr.write(`tg-timer: post-processing failed: ${processingError}\n`)
  if (!progress.logWritten) {
    progress.lastLogFile = await timerLastLogFallbackWrite(input, progress, processingError)
    if (progress.lastLogFile) input.stderr.write(`tg-timer: last run log: ${progress.lastLogFile}\n`)
  }
  const alertWanted = input.run.code !== 0 || input.run.updateApplied
  if (!progress.notificationAttempted && alertWanted) {
    progress.notificationAttempted = true
    const prefix = input.env.TG_TIMER_PREFIX ?? ""
    const notice = await telegramMessageSend({
      alert: true,
      configuration: input.options.configuration,
      env: input.options.env,
      envFile: input.options.envFile,
      fetch: input.options.fetch,
      message: `${prefix}${input.options.name}: tg-timer post-processing failed (${processingError}); exit code ${input.run.code}`,
      signal: input.options.signal,
    })
    progress.notified = notice.success
  }
  return { ...progress, processingError }
}

async function telegramTimerRun(options: TelegramTimerRunOptions): Promise<Result<TelegramTimerRunResult>> {
  const op = "telegramTimerRun"
  if (options.command.length === 0) return createResultError(op, "a command is required")

  const env = { ...(options.env ?? process.env) }
  const home = env.HOME ?? homedir()
  env.PATH = `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin:${env.PATH ?? ""}`
  const stdout = timerOutputResolve(options.stdout, process.stdout)
  const stderr = timerOutputResolve(options.stderr, process.stderr)
  const now = options.now ?? (() => new Date())
  const started = now()
  let workDirectory: string

  try {
    if (options.logFile) await mkdir(dirname(options.logFile), { recursive: true })
    workDirectory = await mkdtemp(join(tmpdir(), "tg-timer-"))
  } catch (error) {
    return createResultError(op, timerErrorMessage(error))
  }

  try {
    const stdoutCapture = timerCaptureCreate(join(workDirectory, "stdout"))
    const stderrCapture = timerCaptureCreate(join(workDirectory, "stderr"))
    const run = await timerCommandRun(options.command, env, stdoutCapture, stderrCapture, stdout, stderr)
    if (run.captureError) stderr.write(`tg-timer: output capture incomplete: ${run.captureError}\n`)
    const finished = await timerRunFinish({
      env,
      now,
      options,
      run,
      started,
      stderr,
      stderrFile: stderrCapture.file,
      stdout,
      stdoutFile: stdoutCapture.file,
      workDirectory,
    })
    return createResult({
      exitCode: run.code,
      lastLogFile: finished.lastLogFile,
      notificationAttempted: finished.notificationAttempted,
      notified: finished.notified,
      ...(finished.processingError ? { processingError: finished.processingError } : {}),
    })
  } catch (error) {
    return createResultError(op, timerErrorMessage(error))
  } finally {
    await rm(workDirectory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export type { TelegramTimerOutput, TelegramTimerRunOptions, TelegramTimerRunResult }
export { telegramTimerRun }

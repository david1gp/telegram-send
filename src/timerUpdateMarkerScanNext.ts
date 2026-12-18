type TimerUpdateMarkerScan = Readonly<{ matched: boolean; overflow: boolean; partial: string }>

const timerUpdateMarkerLine = "UPDATE_APPLIED=1"
const timerUpdateMarkerLineMaxLength = 256

/**
 * Incrementally finds the exact `UPDATE_APPLIED=1` line in streamed stdout without keeping it.
 * A line longer than the marker can never match, so its text is dropped instead of buffered.
 * Call with "\n" once the stream ends so a final unterminated line is checked too.
 */
function timerUpdateMarkerScanNext(scan: TimerUpdateMarkerScan, text: string): TimerUpdateMarkerScan {
  let { matched, overflow, partial } = scan
  let lineStart = 0
  let newline = text.indexOf("\n")
  while (newline !== -1) {
    const segmentLength = newline - lineStart
    if (!overflow && partial.length + segmentLength <= timerUpdateMarkerLineMaxLength) {
      const line = (partial + text.slice(lineStart, newline)).replace(/\r$/, "")
      if (line === timerUpdateMarkerLine) matched = true
    }
    partial = ""
    overflow = false
    lineStart = newline + 1
    newline = text.indexOf("\n", lineStart)
  }
  if (!overflow) {
    partial += text.slice(lineStart)
    if (partial.length > timerUpdateMarkerLineMaxLength) {
      partial = ""
      overflow = true
    }
  }
  return { matched, overflow, partial }
}

export type { TimerUpdateMarkerScan }
export { timerUpdateMarkerScanNext }

import { expect, test } from "bun:test"
import { timerUpdateMarkerScanNext } from "../src/timerUpdateMarkerScanNext.js"

const initialScan = { matched: false, overflow: false, partial: "" }

test("finds the update marker when its line is split across output chunks", () => {
  let scan = timerUpdateMarkerScanNext(initialScan, "work done\nUPDATE_AP")
  expect(scan.matched).toBe(false)
  scan = timerUpdateMarkerScanNext(scan, "PLIED=1\r\nmore\n")
  expect(scan.matched).toBe(true)
})

test("finds an unterminated final marker line once the stream ends", () => {
  const scan = timerUpdateMarkerScanNext(initialScan, "UPDATE_APPLIED=1")
  expect(scan.matched).toBe(false)
  expect(timerUpdateMarkerScanNext(scan, "\n").matched).toBe(true)
})

test("ignores the marker inside a line that is too long to buffer", () => {
  const longLine = `${"x".repeat(1024 * 1024)}UPDATE_APPLIED=1`
  let scan = timerUpdateMarkerScanNext(initialScan, longLine.slice(0, 500_000))
  scan = timerUpdateMarkerScanNext(scan, `${longLine.slice(500_000)}\n`)
  expect(scan.matched).toBe(false)
  expect(scan.partial).toBe("")
})

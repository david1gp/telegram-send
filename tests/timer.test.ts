import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { telegramTimerRun, telegramTimerSummaryParse, telegramTimerSummaryRender } from "../src/index.js"

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function testDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "telegram-timer-test-"))
  temporaryDirectories.push(directory)
  return directory
}

function commandFor(script: string): readonly string[] {
  return [process.execPath, "-e", script]
}

function timerRequestText(input: unknown, init: RequestInit | undefined): Readonly<{ method: string; text: string }> {
  const url = String(input)
  const body = init?.body as URLSearchParams | FormData | undefined
  const text = body instanceof URLSearchParams ? (body.get("text") ?? "") : String(body?.get("caption") ?? "")
  return { method: url.slice(url.lastIndexOf("/") + 1), text }
}

test("ignores malformed structured metadata and unsafe URLs without throwing", () => {
  expect(telegramTimerSummaryParse("UPDATE_SUMMARY={bad json}")).toBeUndefined()
  expect(
    telegramTimerSummaryParse('UPDATE_SUMMARY={"items":[{"name":"only batch item","to":"1"}]}')?.items,
  ).toHaveLength(1)
  const summary = telegramTimerSummaryParse(
    'UPDATE_SUMMARY={"name":"<release>","releaseUrl":"file:///etc/passwd","items":[null,{"name":"pkg","to":"2","releaseUrl":"https://example.com/r"}]}',
  )
  expect(summary).toBeDefined()
  if (!summary) return
  const rendered = telegramTimerSummaryRender(summary)
  expect(rendered.title).toBe("<release>")
  expect(rendered.titleHtml).toBe("&lt;release&gt;")
  expect(rendered.detailsHtml).not.toContain("file:")
  expect(rendered.detailsHtml).toContain('href="https://example.com/r"')
})

test("sends a quiet text message without a log document on success", async () => {
  const directory = await testDirectory()
  const requests: Array<{ method: string; text: string; quiet: boolean; hasDocument: boolean }> = []
  const result = await telegramTimerRun({
    command: commandFor("console.log('- vite: 8.3.2 -> 8.3.3, patch'); console.log('UPDATE_APPLIED=1')"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      const body = init?.body as URLSearchParams | FormData
      requests.push({
        ...timerRequestText(input, init),
        quiet: String(body.get("disable_notification")) === "true",
        hasDocument: body instanceof FormData && body.has("document"),
      })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "bun_update_global",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(0)
  expect(result.data.notificationAttempted).toBe(true)
  expect(result.data.notified).toBe(true)
  expect(requests).toHaveLength(1)
  expect(requests[0]?.method).toBe("sendMessage")
  expect(requests[0]?.hasDocument).toBe(false)
  expect(requests[0]?.quiet).toBe(true)
  expect(requests[0]?.text).toContain("<b>bun_update_global</b>: 1 package updated in")
  expect(requests[0]?.text).toContain("- vite: 8.3.2 -&gt; 8.3.3, patch")
})

test("exit 3 always alerts with needs attention and the generic summary", async () => {
  const directory = await testDirectory()
  const requests: Array<{ method: string; text: string; quiet: boolean }> = []
  const result = await telegramTimerRun({
    command: commandFor("console.log('== summary: warning convention test'); process.exit(3)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      const body = init?.body as FormData
      requests.push({ ...timerRequestText(input, init), quiet: String(body.get("disable_notification")) === "true" })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "any_job",
  })
  expect(result.success && result.data.exitCode).toBe(3)
  expect(result.success && result.data.notified).toBe(true)
  expect(requests).toHaveLength(1)
  expect(requests[0]?.method).toBe("sendDocument")
  expect(requests[0]?.quiet).toBe(false)
  expect(requests[0]?.text).toContain("needs attention: warning convention test")
  expect(requests[0]?.text).toContain("⚠️")
  expect(requests[0]?.text).not.toContain("❌")
})

test("a marked success sends its generic summary", async () => {
  const directory = await testDirectory()
  const requests: Array<{ method: string; text: string }> = []
  const result = await telegramTimerRun({
    command: commandFor("console.log('== summary: success convention test'); console.log('UPDATE_APPLIED=1')"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      requests.push(timerRequestText(input, init))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "any_job",
  })
  expect(result.success && result.data.notified).toBe(true)
  expect(requests).toHaveLength(1)
  expect(requests[0]?.method).toBe("sendMessage")
  expect(requests[0]?.text).toContain("success convention test")
  expect(requests[0]?.text).toContain("✅")
})

test("attaches the log document and names the failed project and reason on failure", async () => {
  const directory = await testDirectory()
  const requests: Array<{ method: string; text: string; quiet: boolean; hasDocument: boolean }> = []
  const documents: string[] = []
  const result = await telegramTimerRun({
    command: commandFor(
      `console.log(${JSON.stringify('UPDATE_SUMMARY={"name":"Repositories","items":[{"name":"dev-servers (failed: fatal: Not possible to fast-forward, aborting.)"}]}')}); process.exit(1)`,
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      const body = init?.body as URLSearchParams | FormData
      requests.push({
        ...timerRequestText(input, init),
        quiet: String(body.get("disable_notification")) === "true",
        hasDocument: body instanceof FormData && body.has("document"),
      })
      if (body instanceof FormData) documents.push(await (body.get("document") as File).text())
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "leo_internal_update",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(1)
  expect(result.data.notificationAttempted).toBe(true)
  expect(requests).toHaveLength(1)
  expect(requests[0]?.method).toBe("sendDocument")
  expect(requests[0]?.hasDocument).toBe(true)
  expect(requests[0]?.quiet).toBe(false)
  expect(requests[0]?.text).toContain("dev-servers (failed: fatal: Not possible to fast-forward, aborting.)")
  expect(requests[0]?.text).toContain("❌")
  expect(requests[0]?.text).toContain("(exit code 1)")
  expect(documents[0]).toContain("=== stdout ===")
  expect(documents[0]).toContain("=== stderr ===")
})

test("falls back to failed names and the last keyword line without a structured summary", async () => {
  const directory = await testDirectory()
  let method = ""
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor(
      "console.log('== failed: dev-servers'); process.stderr.write('hint: diverging\\nfatal: Not possible to fast-forward, aborting.\\n'); process.exit(1)",
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      ;({ method, text: caption } = timerRequestText(input, init))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "leo_internal_update",
  })

  expect(result.success).toBe(true)
  expect(method).toBe("sendDocument")
  expect(caption).toContain("failed: dev-servers (fatal: Not possible to fast-forward, aborting.; exit code 1)")
  expect(caption).toContain("❌")
})

test("streams command output, preserves failure status, and alerts with a document", async () => {
  const directory = await testDirectory()
  const output = { stdout: "", stderr: "" }
  const requests: RequestInit[] = []
  const result = await telegramTimerRun({
    command: commandFor("process.stdout.write('out\\n'); process.stderr.write('err\\n'); process.exit(7)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (_input, init) => {
      requests.push(init ?? {})
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "failing job",
    stderr: { write: (text) => (output.stderr += text) },
    stdout: { write: (text) => (output.stdout += text) },
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(7)
  expect(output.stdout).toContain("out\n")
  expect(output.stderr).toContain("err\n")
  expect(requests).toHaveLength(1)
  const body = requests[0]?.body as FormData
  expect(body.get("disable_notification")).toBe("false")
  expect(body.get("parse_mode")).toBe("HTML")
  expect(await (body.get("document") as File).text()).toContain("=== stdout ===")
})

test("retries a failed HTML message as plain text without changing the command status", async () => {
  const directory = await testDirectory()
  const captions: string[] = []
  let stderr = ""
  const result = await telegramTimerRun({
    command: commandFor("console.log('UPDATE_APPLIED=1')"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      captions.push(timerRequestText(input, init).text)
      return captions.length === 1
        ? new Response(JSON.stringify({ ok: false, description: "bad HTML" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "updated job",
    stderr: { write: (text) => (stderr += text) },
  })

  expect(stderr).toContain("HTML message failed: sendMessage failed: bad HTML; retrying as plain text")
  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(0)
  expect(captions).toHaveLength(2)
  expect(captions[0]).toContain("<b>updated job</b>")
  expect(captions[1]).toContain("updated job: ok")
})

test("reports the HTML document error and retries a failed job with a plain caption", async () => {
  const directory = await testDirectory()
  let stderr = ""
  let attempts = 0
  const result = await telegramTimerRun({
    command: commandFor("process.exit(7)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async () => {
      attempts++
      return attempts === 1
        ? new Response(JSON.stringify({ ok: false, description: "bad caption" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "failed job",
    stderr: { write: (text) => (stderr += text) },
  })
  expect(result.success && result.data.exitCode).toBe(7)
  expect(attempts).toBe(2)
  expect(stderr).toContain("HTML document caption failed: sendDocument failed: bad caption; retrying as plain text")
})

test("summarizes changed packages with their names and classifications in HTML and plain captions", async () => {
  const directory = await testDirectory()
  const captions: string[] = []
  const times = [new Date(0), new Date(8_000)]
  const result = await telegramTimerRun({
    command: commandFor(
      [
        "console.log('- vite: 8.3.2 -> 8.3.3, patch')",
        "console.log('- esbuild: 0.25.0 -> 0.25.1, minor')",
        "console.log('- bun: 1.4.2 -> 1.4.2, unchanged')",
        "console.log('UPDATE_APPLIED=1')",
      ].join("; "),
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      captions.push(timerRequestText(input, init).text)
      return captions.length === 1
        ? new Response(JSON.stringify({ ok: false, description: "bad HTML" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "bun_update_global",
    now: () => times.shift() ?? new Date(8_000),
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(0)
  expect(captions).toHaveLength(2)
  expect(captions[0]).toContain("<b>bun_update_global</b>: 2 packages updated in 8s ✅")
  expect(captions[0]).toContain("- vite: 8.3.2 -&gt; 8.3.3, patch")
  expect(captions[0]).toContain("- esbuild: 0.25.0 -&gt; 0.25.1, minor")
  expect(captions[0]).not.toContain("- bun:")
  expect(captions[1]).toContain("bun_update_global: 2 packages updated in 8s ✅")
  expect(captions[1]).toContain("- vite: 8.3.2 -> 8.3.3, patch")
  expect(captions[1]).toContain("- esbuild: 0.25.0 -> 0.25.1, minor")
  expect(captions[1]).not.toContain("- bun:")
  expect(captions[0]).toContain("<b>bun_update_global</b>")
  expect(captions[1]).not.toContain("<b>")
})

test("formats repository update counts as categorized details without counts in the heading", async () => {
  const directory = await testDirectory()
  const captions: string[] = []
  const times = [new Date(0), new Date(125_000)]
  const result = await telegramTimerRun({
    command: commandFor(
      [
        "console.log('== summary: created=0 updated=5 unchanged=23')",
        "console.log('updated: x y z')",
        "console.log('unchanged: a b')",
        "console.log('UPDATE_APPLIED=1')",
      ].join("; "),
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      captions.push(timerRequestText(input, init).text)
      return captions.length === 1
        ? new Response(JSON.stringify({ ok: false, description: "bad HTML" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "opensource_update",
    now: () => times.shift() ?? new Date(125_000),
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(captions[0]).toContain("<b>opensource_update</b>: in 125s ✅")
  expect(captions[0]).toContain("* 5 updated: x, y, z")
  expect(captions[0]).toContain("* 23 unchanged")
  expect(captions[0]).not.toContain("created=0")
  expect(captions[1]).toContain("opensource_update: in 125s ✅")
  expect(captions[1]).toContain("* 5 updated: x, y, z")
  expect(captions[1]).toContain("* 23 unchanged")
})

test("does not notify a marked successful repository summary when every count is zero", async () => {
  const directory = await testDirectory()
  let fetchCalls = 0
  const result = await telegramTimerRun({
    command: commandFor("console.log('== summary: created=0 updated=0 unchanged=0'); console.log('UPDATE_APPLIED=1')"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async () => {
      fetchCalls += 1
      return new Response(JSON.stringify({ ok: true }))
    },
    name: "leo_customers_update",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.notificationAttempted).toBe(false)
  expect(fetchCalls).toBe(0)
})

test("formats logs_cleanup counts as categorized details without counts in the heading", async () => {
  const directory = await testDirectory()
  const captions: string[] = []
  const result = await telegramTimerRun({
    command: commandFor(
      [
        "console.log('== summary: deleted=3 trimmed=0 pruned_inv=1 dir=/home/example/.config/timers/logs')",
        "console.log('deleted: a.log b.log c.log')",
        "console.log('pruned_inv: job.last.log.10')",
        "console.log('UPDATE_APPLIED=1')",
      ].join("; "),
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      captions.push(timerRequestText(input, init).text)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "logs_cleanup",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(captions).toHaveLength(1)
  expect(captions[0]).toContain("<b>logs_cleanup</b>: in 0s ✅")
  expect(captions[0]).toContain("* 3 deleted: a.log, b.log, c.log")
  expect(captions[0]).toContain("* 1 pruned_inv: job.last.log.10")
  expect(captions[0]).not.toContain("deleted=3")
  expect(captions[0]).not.toContain("trimmed")
  expect(captions[0]).not.toContain("dir=")
})

test("does not notify a marked successful logs_cleanup summary when every count is zero", async () => {
  const directory = await testDirectory()
  let fetchCalls = 0
  const result = await telegramTimerRun({
    command: commandFor(
      "console.log('== summary: deleted=0 trimmed=0 pruned_inv=0 dir=/home/example/.config/timers/logs'); console.log('UPDATE_APPLIED=1')",
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async () => {
      fetchCalls += 1
      return new Response(JSON.stringify({ ok: true }))
    },
    name: "logs_cleanup",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.notificationAttempted).toBe(false)
  expect(fetchCalls).toBe(0)
})

test("alerts on command failure even when its repository summary counts are all zero", async () => {
  const directory = await testDirectory()
  let fetchCalls = 0
  const result = await telegramTimerRun({
    command: commandFor(
      "console.log('== summary: created=0 updated=0 unchanged=0'); console.log('UPDATE_APPLIED=1'); process.exit(1)",
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async () => {
      fetchCalls += 1
      return new Response(JSON.stringify({ ok: true }))
    },
    name: "leo_customers_update",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.notificationAttempted).toBe(true)
  expect(fetchCalls).toBe(1)
})

test("preserves the legacy single-updater summary", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor("console.log('- cache: 1.0 -> 2.0'); console.log('UPDATE_APPLIED=1')"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "legacy updater",
  })

  expect(result.success).toBe(true)
  expect(caption).toContain("<b>legacy updater</b>: 1.0 -&gt; 2.0 in")
  expect(caption).not.toContain("packages updated")
})

test("renders structured single-update versions and labeled safe links in HTML and plain fallback", async () => {
  const directory = await testDirectory()
  const captions: string[] = []
  const result = await telegramTimerRun({
    command: commandFor(
      `console.log(${JSON.stringify('UPDATE_SUMMARY={"name":"Bun <stable>","from":"1.2&","to":"1.3","releaseUrl":"https://example.com/releases/1.3?a=1&b=2","changelogUrl":"javascript:alert(1)","compareUrl":"https://example.com/compare/1.2...1.3"}')}); console.log('UPDATE_APPLIED=1')`,
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      captions.push(timerRequestText(input, init).text)
      return captions.length === 1
        ? new Response(JSON.stringify({ ok: false, description: "bad HTML" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "bun updater",
  })

  expect(result.success).toBe(true)
  expect(captions).toHaveLength(2)
  expect(captions[0]).toContain("<b>Bun &lt;stable&gt;</b>")
  expect(captions[0]).toContain("1.2&amp; -&gt; 1.3")
  expect(captions[0]).toContain('<a href="https://example.com/releases/1.3?a=1&amp;b=2">Release</a>')
  expect(captions[0]).toContain('<a href="https://example.com/compare/1.2...1.3">Changes</a>')
  expect(captions[0]).not.toContain("javascript:")
  expect(captions[1]).toContain("bun updater: Bun <stable> in")
  expect(captions[1]).toContain("1.2& -> 1.3")
  expect(captions[1]).toContain("Release: https://example.com/releases/1.3?a=1&b=2")
  expect(captions[1]).not.toContain("javascript:")
})

test("renders structured batch entries compactly and suppresses metadata-only successful no-ops", async () => {
  const directory = await testDirectory()
  let caption = ""
  const changed = await telegramTimerRun({
    command: commandFor(
      `console.log(${JSON.stringify('UPDATE_SUMMARY={"name":"System updates","items":[{"name":"openssl","from":"3.0","to":"3.1","changelogUrl":"https://example.com/openssl"},{"name":"curl","from":"8.0","to":"8.1","releaseUrl":"https://example.com/curl"}]}')}); console.log('UPDATE_APPLIED=1')`,
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "system update",
  })
  expect(changed.success).toBe(true)
  expect(caption).toContain("<b>System updates</b>")
  expect(caption).toContain("openssl: 3.0 -&gt; 3.1")
  expect(caption).toContain("curl: 8.0 -&gt; 8.1")
  expect(caption).toContain(">Changelog</a>")
  expect(caption).toContain(">Release</a>")

  let fetchCalls = 0
  const noOp = await telegramTimerRun({
    command: commandFor(`console.log('UPDATE_SUMMARY={"name":"no-op","releaseUrl":"https://example.com"}')`),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async () => {
      fetchCalls += 1
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "no-op",
  })
  expect(noOp.success).toBe(true)
  if (noOp.success) expect(noOp.data.notificationAttempted).toBe(false)
  expect(fetchCalls).toBe(0)
})

test("keeps structured failure reports useful without links or versions", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor(`console.log('UPDATE_SUMMARY={"name":"Registry refresh"}'); process.exit(9)`),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (_input, init) => {
      caption = String((init?.body as FormData | undefined)?.get("caption"))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "registry updater",
  })
  expect(result.success).toBe(true)
  expect(caption).toContain("<b>Registry refresh</b> (exit code 9) in")
  expect(caption).toContain("❌")
  expect(caption).toContain("❌")
  expect(caption).not.toContain("exit:")
  expect(caption).not.toContain("<pre>")
})

test("keeps all 21 shared-policy package details when caption metadata exceeds the limit", async () => {
  const directory = await testDirectory()
  const packageNames = [
    "svgo",
    "vite",
    "@rsbuild/core",
    "@adaptive-ds/forgejo-cli",
    "@adaptive-ds/project-registry",
    "@adaptive-ds/zitadel-cli",
    "@adaptive-ds/telegram-send",
    "@adaptive-ds/result",
    "valibot",
    "david1gp/codex-imagen",
    "mmx-cli",
    "ctx7@latest",
    "@biomejs/biome",
    "prettier",
    "wrangler",
    "typescript",
    "agent-browser",
    "playwright",
    "@bitwarden/cli@2024.12.0",
    "t3@latest",
    "@earendil-works/pi-coding-agent",
  ]
  const outputLines = packageNames.map((name) => `console.log(${JSON.stringify(`- ${name}: 1 -> 2, patch`)})`)
  outputLines.push("console.log('UPDATE_APPLIED=1')")
  const captions: string[] = []
  const times = [new Date(0), new Date(8_000)]
  const result = await telegramTimerRun({
    command: commandFor(outputLines.join("; ")),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, HOSTNAME: "h".repeat(700), XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      captions.push(timerRequestText(input, init).text)
      return captions.length === 1
        ? new Response(JSON.stringify({ ok: false, description: "bad HTML" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "bun_update_global",
    now: () => times.shift() ?? new Date(8_000),
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(0)
  expect(captions).toHaveLength(2)
  expect(captions[0]?.length).toBeLessThanOrEqual(1024)
  expect(captions[0]).toContain("21 packages updated in 8s")
  expect(captions[0]).not.toContain("<pre>")
  expect(captions[1]?.length).toBeLessThanOrEqual(1024)
  expect(captions[1]).toContain("21 packages updated in 8s")
  expect(captions[1]).not.toContain("\njob:")
  for (const name of packageNames) {
    expect(captions[0]).toContain(`- ${name}: 1 -&gt; 2, patch`)
    expect(captions[1]).toContain(`- ${name}: 1 -> 2, patch`)
  }
})

test("bounds the header fallback for oversized job, prefix, and structured title values", async () => {
  const directory = await testDirectory()
  const captions: string[] = []
  const output = `UPDATE_SUMMARY=${JSON.stringify({ name: "<title>&".repeat(300), to: "2" })}\nUPDATE_APPLIED=1`
  const result = await telegramTimerRun({
    command: commandFor(`console.log(${JSON.stringify(output)})`),
    configuration: { botToken: "token", chatId: "chat" },
    env: {
      HOME: directory,
      TG_TIMER_PREFIX: "<b>prefix & </b>".repeat(300),
      XDG_CONFIG_HOME: directory,
    },
    fetch: async (input, init) => {
      captions.push(timerRequestText(input, init).text)
      return captions.length === 1
        ? new Response(JSON.stringify({ ok: false, description: "retry as plain" }), { status: 400 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "<job>&".repeat(30),
  })

  expect(result.success).toBe(true)
  expect(captions).toHaveLength(2)
  expect(captions[0]?.length).toBeLessThanOrEqual(1024)
  expect(captions[1]?.length).toBeLessThanOrEqual(1024)
  expect(captions[0]).toBe("Timer report")
  expect(captions[1]).toBe("Timer report")
})

test("does not promote unchanged classified packages and deduplicates repeated package details", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor(
      [
        "console.log('- vite: 1.0.0 -> 2.0.0, patch')",
        "console.log('- vite: 1.0.0 -> 2.0.0, patch')",
        "console.log('- bun: 1.4.2 -> 1.4.2, unchanged')",
        "console.log('- bun: 1.4.2 -> 1.4.2, unchanged')",
        "console.log('UPDATE_APPLIED=1')",
      ].join("; "),
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "bun_update_global",
  })

  expect(result.success).toBe(true)
  expect(caption).toContain("1 package updated")
  const summary = caption
  expect(summary.match(/- vite:/g)).toHaveLength(1)
  expect(summary).not.toContain("- bun:")
  expect(summary).not.toContain("1.4.2 -> 1.4.2")
})

test("does not notify a successful no-op and rotates ten last-run snapshots", async () => {
  const directory = await testDirectory()
  const logDirectory = join(directory, ".config", "timers", "logs")
  let fetchCalls = 0
  for (let index = 0; index < 11; index += 1) {
    const result = await telegramTimerRun({
      command: commandFor("console.log('unchanged')"),
      configuration: { botToken: "token", chatId: "chat" },
      env: { HOME: directory },
      fetch: async () => {
        fetchCalls += 1
        return new Response(JSON.stringify({ ok: true }))
      },
      name: "no-op",
    })
    expect(result.success).toBe(true)
  }

  expect(fetchCalls).toBe(0)
  expect(await readFile(join(logDirectory, "no-op.last.log"), "utf8")).toContain("unchanged")
  expect(await Bun.file(join(logDirectory, "no-op.last.log.9")).exists()).toBe(true)
  expect(await Bun.file(join(logDirectory, "no-op.last.log.10")).exists()).toBe(false)
})

test("limits an included log file and the notification document", async () => {
  const directory = await testDirectory()
  const logFile = join(directory, "nested", "job.log")
  await mkdir(join(directory, "nested"), { recursive: true })
  await Bun.write(logFile, "0123456789abcdefghij")
  let documentText = ""
  const result = await telegramTimerRun({
    command: commandFor("console.log('UPDATE_APPLIED=1'); console.log('1234567890'); process.exit(1)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory },
    fetch: async (_input, init) => {
      const documentFile = (init?.body as FormData | undefined)?.get("document") as File
      documentText = await documentFile.text()
      return new Response(JSON.stringify({ ok: true }))
    },
    logFile,
    maxDocumentBytes: 80,
    maxLogFileBytes: 5,
    name: "bounded",
  })

  expect(result.success).toBe(true)
  expect(new TextEncoder().encode(documentText).byteLength).toBeLessThanOrEqual(80)
  expect(documentText).toContain("fghij")
})

test("prefers the last keyword line for the failure detail", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor("process.stderr.write('warning: cannot read cache\\nfatal: boom\\n'); process.exit(1)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "keyword_job",
  })

  expect(result.success).toBe(true)
  expect(caption).toContain("failed (fatal: boom; exit code 1)")
  expect(caption).not.toContain("cannot read cache")
})

test("falls back to the last unmatched stderr lines with the exit code", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor(
      "process.stderr.write('first noise\\nopencodeExecutablePatch: /path/opencode.exe: Unrecognized Report diagnostics call\\n'); process.exit(1)",
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "opencode_skills_cleanup",
  })

  expect(result.success).toBe(true)
  expect(caption).toContain("Unrecognized Report diagnostics call")
  expect(caption).toContain("exit code 1")
})

test("falls back to stdout lines when stderr is empty", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor("console.log('something broke quietly'); process.exit(2)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "quiet_job",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(2)
  expect(caption).toContain("something broke quietly")
  expect(caption).toContain("exit code 2")
})

test("caps fallback detail at the last three output lines", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal source code passed to a subprocess
      "for (let step = 1; step <= 5; step += 1) process.stderr.write(`step ${step} done\\n`); process.exit(1)",
    ),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "long_job",
  })

  expect(result.success).toBe(true)
  expect(caption).toContain("step 3 done; step 4 done; step 5 done")
  expect(caption).not.toContain("step 1 done")
  expect(caption).not.toContain("step 2 done")
})

test("names the exit code when failure output is empty", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor("process.exit(1)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "silent_job",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(1)
  expect(caption).toContain("silent_job</b>: failed (exit code 1) in")
})

test("reports the signal when the command is killed", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor("process.kill(process.pid, 'SIGTERM')"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "killed_job",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(128)
  expect(caption).toContain("killed by SIGTERM")
})

test("reports a command that fails to start with exit code 127", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: ["definitely-missing-tg-timer-binary"],
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "missing_job",
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(127)
  expect(caption).toContain("failed to start")
  expect(caption).toContain("exit code 127")
})

test("strips ANSI escapes and truncates long failure lines", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor("process.stderr.write('\\x1b[31m' + 'e'.repeat(300) + '\\x1b[0m\\n'); process.exit(1)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "ansi_job",
  })

  expect(result.success).toBe(true)
  expect(caption).toContain("e".repeat(160))
  expect(caption).not.toContain("e".repeat(161))
  expect(caption).not.toContain("")
})

test("escapes HTML in fallback failure detail", async () => {
  const directory = await testDirectory()
  let caption = ""
  const result = await telegramTimerRun({
    command: commandFor("process.stderr.write('<b>oops</b> broke\\n'); process.exit(1)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      caption = timerRequestText(input, init).text
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "html_job",
  })

  expect(result.success).toBe(true)
  expect(caption).toContain("&lt;b&gt;oops&lt;/b&gt; broke")
  expect(caption).not.toContain("<b>oops</b>")
})

test("keeps the child exit code and writes a bounded last-run log for output over 100 MB", async () => {
  const directory = await testDirectory()
  const chunkBytes = 1024 * 1024
  const script = `const chunk = Buffer.alloc(${chunkBytes}, 120); for (let i = 0; i < 110; i += 1) process.stdout.write(chunk); process.exitCode = 1`
  const documents: string[] = []
  const result = await telegramTimerRun({
    command: commandFor(script),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (_input, init) => {
      const file = (init?.body as FormData | undefined)?.get("document") as File
      documents.push(`${file.size}`)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "huge_output",
    stderr: { write: () => undefined },
    stdout: { write: () => undefined },
  })

  expect(result.success && result.data.exitCode).toBe(1)
  expect(result.success && result.data.notified).toBe(true)
  const lastLog = await readFile(join(directory, "timers", "logs", "huge_output.last.log"))
  expect(lastLog.byteLength).toBeLessThan(40 * 1024 * 1024)
  expect(lastLog.toString("utf8")).toContain("\nexit: 1\n")
  expect(lastLog.toString("utf8")).toContain("(stdout is 115343360 bytes - showing the last 16777216 bytes)")
  expect(documents).toHaveLength(1)
  expect(Number(documents[0])).toBeLessThan(45 * 1024 * 1024)
})

test("keeps the child exit code, writes last.log with a note, and alerts when post-processing throws", async () => {
  const directory = await testDirectory()
  const texts: string[] = []
  let clockCalls = 0
  const result = await telegramTimerRun({
    command: commandFor("console.log('partial output'); process.exit(4)"),
    configuration: { botToken: "token", chatId: "chat" },
    env: { HOME: directory, XDG_CONFIG_HOME: directory },
    fetch: async (input, init) => {
      texts.push(timerRequestText(input, init).text)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    name: "broken_post",
    now: () => {
      clockCalls += 1
      if (clockCalls === 2) throw new Error("clock unavailable")
      return new Date()
    },
    stderr: { write: () => undefined },
    stdout: { write: () => undefined },
  })

  expect(result.success).toBe(true)
  if (!result.success) return
  expect(result.data.exitCode).toBe(4)
  expect(result.data.processingError).toContain("clock unavailable")
  const lastLog = await readFile(join(directory, "timers", "logs", "broken_post.last.log"), "utf8")
  expect(lastLog).toContain("exit: 4")
  expect(lastLog).toContain("note: tg-timer could not finish processing the output: clock unavailable")
  expect(lastLog).toContain("partial output")
  expect(texts).toHaveLength(1)
  expect(texts[0]).toContain("tg-timer post-processing failed (clock unavailable); exit code 4")
})

import { readFile } from "fs/promises"

import { test, expect, Page } from "@playwright/test"

import {
  apiHeaders,
  apiUrl,
  skipWithoutCreds,
  freeStorageState,
  gotoDashboard,
  openWorkspace,
  ensureCompletedTutorialRun,
  ensureTutorialRecords,
  RUN_TEST_TIMEOUT_MS,
  DATA_WS,
} from "./helpers"

// Record page: list, expand, copy, delete, downloads (single and multi-select).

// The records the hook imports are a precondition, not a maybe: this used to
// answer null on an unrendered table (isVisible does not wait), and each test
// then skipped - which reads as a pass in the summary the sheets are signed
// off against
async function firstRecordRow(page: Page) {
  const row = page.locator('tr:has([data-testid="reproduce-button"])').first()
  await expect(row).toBeVisible({ timeout: 30_000 })
  return row
}

// The table pages on the client, 10 rows by default, so once the workspace
// holds a full page a copy or a delete no longer changes the rows on screen.
// The pager's "1–10 of N" counts the whole list. A workspace that keeps
// earlier runs' records (production's, where global setup does not clear it)
// is past one page.
async function readRecordTotal(page: Page): Promise<number> {
  const pager = page.locator(
    'div.MuiPaper-root:has([data-testid="select-all-checkbox"]) ' +
      ".MuiTablePagination-displayedRows",
  )
  const match = (await pager.textContent())?.trim().match(/of (\d+)$/)
  return match ? Number(match[1]) : NaN
}

async function recordTotal(page: Page): Promise<number> {
  let total = NaN
  await expect
    .poll(async () => (total = await readRecordTotal(page)), {
      message: "the record table's pager shows no total",
      timeout: 15_000,
    })
    .not.toBeNaN()
  return total
}

async function expectRecordTotal(page: Page, total: number, timeout: number) {
  await expect
    .poll(() => readRecordTotal(page), {
      message: "records counted by the table's pager",
      timeout,
    })
    .toBe(total)
}

test.describe("Record Management", () => {
  test.use({ storageState: freeStorageState() })

  test.beforeEach(async ({ page }) => {
    test.setTimeout(180_000)
    skipWithoutCreds()
    await gotoDashboard(page)
    await openWorkspace(page, DATA_WS)
    await ensureTutorialRecords(page, DATA_WS)
  })

  test("REC-01 - Record page loads and shows records", async ({ page }) => {
    // beforeEach guarantees records exist, so no "No records" fallback —
    // it could mask a table that failed to render its rows
    await expect(page.locator("text=Timestamp").first()).toBeVisible({
      timeout: 15_000,
    })
    await expect(
      page.locator('tr:has([data-testid="reproduce-button"])').first(),
    ).toBeVisible()
  })

  // Row 507: the other side of REC-01. A table that failed to render its rows
  // looks exactly like an empty workspace, so the empty case needs its own
  // fixture rather than being inferred from a passing REC-01.
  test("REC-10 - A workspace with no runs shows the record table with no rows", async ({
    page,
  }) => {
    // Not "e2e-empty-*": WF-07 owns a workspace called exactly "e2e-empty" and
    // two names that differ only by a suffix are a trap for the next person
    const empty = `e2e-norecords-${Date.now()}`
    const id = await openWorkspace(page, empty)
    try {
      await page.locator('button[role="tab"]:has-text("Record")').click()
      // The table itself renders - this is an empty list, not a missing page
      await expect(page.locator("text=Timestamp").first()).toBeVisible({
        timeout: 15_000,
      })
      // Counted with the grid's own row class rather than the reproduce-button
      // locator: renaming that testid would otherwise leave this green while
      // hiding a grid that renders rows but drops the action.
      await expect(page.locator(".MuiDataGrid-row")).toHaveCount(0)
      await expect(
        page.locator('tr:has([data-testid="reproduce-button"])'),
      ).toHaveCount(0)
    } finally {
      await page.request.delete(`${apiUrl()}/workspace/${id}`, {
        headers: await apiHeaders(page),
      })
    }
  })

  test("REC-02 - Expand record shows workflow parameters", async ({ page }) => {
    const row = await firstRecordRow(page)

    await row.locator('[aria-label="expand row"]').click()
    // `text=Function` is a case-insensitive substring, so it matched the page
    // with the panel's own table absent. The claim is the per-node table: its
    // four columns, and a row naming a function and its node id.
    const panel = page
      .locator("td")
      .filter({ has: page.getByText("Details", { exact: true }) })
    await expect(panel).toBeVisible({ timeout: 10_000 })
    await expect(panel.locator("thead th")).toHaveText([
      "Function",
      "nodeID",
      "Success",
      "NWB",
    ])
    const nodeCells = panel.locator("tbody tr").first().locator("th, td")
    await expect(nodeCells.nth(0)).not.toBeEmpty()
    await expect(nodeCells.nth(1)).not.toBeEmpty()
  })

  test("REC-03 - Copy single record", async ({ page }) => {
    test.setTimeout(120_000)
    const row = await firstRecordRow(page)

    const total = await recordTotal(page)

    await row.locator('input[type="checkbox"]').check()
    await page.locator('button:has-text("COPY")').click()
    // Assert the copy itself, not only its effect on the grid: without this a
    // refused copy reads as a row count that never moves, and the failure says
    // "expected 5, received 4" with no hint of why.
    const copied = page.waitForResponse(
      (r) => /\/experiments\/copy\//.test(r.url()),
      { timeout: 60_000 },
    )
    await page.locator('[role="dialog"] button:has-text("copy")').click()
    const response = await copied
    expect(
      response.ok(),
      `POST experiments/copy returned ${response.status()}: ${await response
        .text()
        .catch(() => "<no body>")}`,
    ).toBeTruthy()

    await expectRecordTotal(page, total + 1, 60_000)
  })

  test("REC-04 - Delete single record", async ({ page }) => {
    test.setTimeout(120_000)
    // Delete the copy made by REC-03 (falls back to making one first)
    let copyRow = page.locator('tr:has-text("_copy")').first()
    if (!(await copyRow.isVisible().catch(() => false))) {
      const row = await firstRecordRow(page)
      await row.locator('input[type="checkbox"]').check()
      await page.locator('button:has-text("COPY")').click()
      await page.locator('[role="dialog"] button:has-text("copy")').click()
      copyRow = page.locator('tr:has-text("_copy")').first()
      await expect(copyRow).toBeVisible({ timeout: 60_000 })
      await row.locator('input[type="checkbox"]').uncheck()
    }

    const total = await recordTotal(page)

    await copyRow.locator('input[type="checkbox"]').check()
    await page.locator('[data-testid="delete-selected-button"]').click()
    await page.locator('[role="dialog"] button:has-text("delete")').click()

    await expectRecordTotal(page, total - 1, 60_000)
  })

  test("REC-05 - Download workflow file", async ({ page }) => {
    const row = await firstRecordRow(page)

    const downloadPromise = page.waitForEvent("download", { timeout: 30_000 })
    await row.locator('[data-testid="workflow-download-button"]').click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toMatch(/^workflow_.*\.yaml$/)

    // A download event fires for a zero-byte or error-page body just as
    // happily, so the row is really about what came down the wire.
    const body = await readFile((await download.path())!, "utf-8")
    expect(body, "the workflow file is empty").not.toHaveLength(0)
    expect(body, "no nodeDict in the workflow file").toContain("nodeDict:")
    // AlgorithmNode specifically: the alternation passed on an export that
    // carried its inputs and dropped every algorithm node.
    expect(body, "no AlgorithmNode in the workflow file").toContain(
      "type: AlgorithmNode",
    )
    // There is no literal "InputNode" type; input nodes serialize as one of
    // the NodeType file-node families (workflow.py).
    expect(body, "no input file node in the workflow file").toMatch(
      /type: (Image|Csv|Fluo|Behavior|HDF5|Matlab|Microscope)FileNode/,
    )
    // Every node keys itself by "<label>_<suffix>" under nodeDict, and each one
    // carries the algorithm path it will run.
    expect(body).toMatch(/^ {2}\w+_\w+:$/m)
    expect(body, "no algorithm path recorded").toMatch(/\n\s+path: \S+/)
  })

  test("REC-06 - Download Snakemake file", async ({ page }) => {
    const row = await firstRecordRow(page)

    const downloadPromise = page.waitForEvent("download", { timeout: 30_000 })
    await row.locator('[data-testid="snakemake-download-button"]').click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toMatch(/^snakemake_.*\.yaml$/)

    // This is a Snakemake *config*, so the payload is a `rules:` mapping - not
    // a Snakefile with `rule` statements. Each entry has to name what it reads,
    // what it writes and which algorithm runs, or the file cannot drive a run.
    const body = await readFile((await download.path())!, "utf-8")
    expect(body, "the Snakemake file is empty").not.toHaveLength(0)
    expect(body, "no rules block in the Snakemake file").toContain("rules:")
    expect(body).toMatch(/^ {2}\w+_\w+:$/m)
    for (const key of ["input:", "output:", "type:"]) {
      expect(body, `no ${key} in any rule`).toContain(key)
    }
  })

  test("REC-07 - Download NWB file @slow", async ({ page }) => {
    // An NWB exists only after a completed run, and global setup deletes the
    // workspace at the start of every run, so the run is this test's
    // precondition. It used to skip on the resulting 404; now it runs the
    // workflow, which is what puts it in the @slow lane.
    test.setTimeout(RUN_TEST_TIMEOUT_MS)
    await ensureCompletedTutorialRun(page, DATA_WS)

    const nwbButton = page
      .locator('tr:has([data-testid="reproduce-button"])')
      .filter({ has: page.getByText("Tutorial1", { exact: true }) })
      .first()
      .locator('[data-testid="nwb-download-button"]')
    // The record's nwb flag lands after "Workflow finished", and the table only
    // reads it when the tab mounts
    await expect(async () => {
      await page.reload()
      await page.locator('button[role="tab"]:has-text("Record")').click()
      await expect(nwbButton).toBeEnabled({ timeout: 15_000 })
    }).toPass({ timeout: 180_000 })

    const nwbResponse = page.waitForResponse((r) => /\/nwb\//.test(r.url()), {
      timeout: 60_000,
    })
    const downloadPromise = page.waitForEvent("download", { timeout: 60_000 })
    await nwbButton.click()
    // The button only enables once a run sets hasNWB, but that flag is not
    // proof the file was written, so check the route answers 200.
    expect((await nwbResponse).status()).toBe(200)

    const download = await downloadPromise
    expect(download.suggestedFilename()).toMatch(/\.nwb$/)

    // The filename alone passed while the API answered 200 with the body
    // `false`: the button builds the blob from whatever it receives, so a 5-byte
    // download still fires the event and still ends in .nwb. Assert the payload.
    const path = await download.path()
    expect(path).not.toBeNull()
    const contents = await readFile(path!)
    expect(contents.byteLength).toBeGreaterThan(64)
    // HDF5, which NWB is built on, opens with this 8-byte signature.
    expect(contents.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
  })

  test("REC-08 - Copy multiple records", async ({ page }) => {
    test.setTimeout(180_000)
    const rows = page.locator('tr:has([data-testid="reproduce-button"])')
    expect(await rows.count()).toBeGreaterThanOrEqual(2)
    const total = await recordTotal(page)

    await rows.nth(0).locator('input[type="checkbox"]').check()
    await rows.nth(1).locator('input[type="checkbox"]').check()
    await page.locator('button:has-text("COPY")').click()
    // As in REC-03: a refused copy fails here with its status, so a total
    // short of the expected one means a copy the list does not show
    const copied = page.waitForResponse(
      (r) => /\/experiments\/copy\//.test(r.url()),
      { timeout: 90_000 },
    )
    await page.locator('[role="dialog"] button:has-text("copy")').click()
    const response = await copied
    expect(
      response.ok(),
      `POST experiments/copy returned ${response.status()}: ${await response
        .text()
        .catch(() => "<no body>")}`,
    ).toBeTruthy()

    await expectRecordTotal(page, total + 2, 60_000)
  })

  test("REC-09 - Delete multiple records", async ({ page }) => {
    test.setTimeout(180_000)
    const copies = page.locator('tr:has-text("_copy")')
    // The copies REC-08 leaves behind, waited for rather than probed
    await expect(copies.nth(1)).toBeVisible({ timeout: 30_000 })

    const total = await recordTotal(page)

    await copies.nth(0).locator('input[type="checkbox"]').check()
    await copies.nth(1).locator('input[type="checkbox"]').check()
    await page.locator('[data-testid="delete-selected-button"]').click()
    await page.locator('[role="dialog"] button:has-text("delete")').click()

    await expectRecordTotal(page, total - 2, 120_000)
  })
})

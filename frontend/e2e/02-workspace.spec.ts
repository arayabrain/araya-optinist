import { test, expect } from "@playwright/test"

import {
  skipWithoutCreds,
  freeStorageState,
  gotoDashboard,
  goToWorkspaces,
  ensureWorkspaceId,
  createWorkspace,
  DATA_WS,
  apiHeaders,
  apiUrl,
  importSampleData,
  login,
  mockPremiumAssignment,
  PREMIUM_USER,
  routeGate,
} from "./helpers"

// Workspace list: create, display, navigation, storage reload, delete

const WS_NAME = `e2e-ws-${Date.now()}`

test.describe("Workspace", () => {
  test.use({ storageState: freeStorageState() })

  test.beforeEach(async ({ page }) => {
    skipWithoutCreds()
    await gotoDashboard(page)
  })

  test("WS-01 - Create new workspace", async ({ page }) => {
    await createWorkspace(page, WS_NAME)

    // A workspace created this second holds no data
    await expect(
      page
        .locator(`.MuiDataGrid-row:has-text("${WS_NAME}")`)
        .first()
        .locator('[data-field="data_usage"]'),
    ).toHaveText("0 Bytes")
  })

  test("WS-02 - Workspace list displays with columns", async ({ page }) => {
    // Own data row: global-setup deletes every e2e-* workspace at run start, so
    // depending on WS-01 makes this red whenever it runs alone or first fails
    await ensureWorkspaceId(page, DATA_WS)
    const listed = page.waitForResponse(
      (r) => /\/workspaces\?/.test(r.url()) && r.request().method() === "GET",
      { timeout: 60_000 },
    )
    await goToWorkspaces(page)
    const { items } = await (await listed).json()
    expect(items.length).toBeGreaterThan(0)

    for (const column of [
      "ID",
      "Workspace Name",
      "Owner",
      "Created",
      "Data size",
    ]) {
      await expect(
        page.getByRole("columnheader", { name: column, exact: true }),
      ).toBeVisible({ timeout: 30_000 })
    }

    // `text=ID` is a case-insensitive substring match on the label; the row's
    // claim is that the listed workspace's own id and name are displayed
    const first = items[0]
    const row = page
      .locator(`.MuiDataGrid-row:has-text("${first.name}")`)
      .first()
    await expect(row.locator('[data-field="display_number"]')).toHaveText(
      String(first.display_number ?? first.id),
    )
    await expect(row.locator('[data-field="name"]')).toContainText(first.name)
  })

  test("WS-03 - Workflow button navigates to workflow page", async ({
    page,
  }) => {
    // Its own row, asserted rather than probed: an empty grid used to skip here,
    // and a skipped row reads as a pass on the sheet it is signed off against
    const id = await ensureWorkspaceId(page, DATA_WS)
    await goToWorkspaces(page)
    const row = page.locator(`.MuiDataGrid-row:has-text("${DATA_WS}")`).first()
    await expect(row).toBeVisible({ timeout: 30_000 })

    await row.locator('button:has-text("Workflow")').click()
    await expect(page).toHaveURL(new RegExp(`/workspaces/${id}$`), {
      timeout: 15_000,
    })
    await expect(
      page.locator('button[role="tab"]:has-text("Workflow")'),
    ).toBeVisible()
  })

  test("WS-04 - Storage reload button refreshes storage", async ({ page }) => {
    await goToWorkspaces(page)
    const reloadButton = page.locator('button:has-text("Reload")')
    await expect(reloadButton).toBeVisible()

    // Held open so the in-flight state can be seen before the result
    const gate = routeGate()
    await page.route("**/workspaces/refresh-storage", async (route) => {
      await gate.held
      await route.continue()
    })
    const refreshed = page.waitForResponse(
      (r) =>
        r.url().includes("/workspaces/refresh-storage") &&
        r.request().method() === "POST",
      { timeout: 60_000 },
    )
    await reloadButton.click()
    await expect(reloadButton).toBeDisabled()
    await expect(
      reloadButton.locator(".MuiCircularProgress-root"),
    ).toBeVisible()
    gate.release()
    const { refreshed_workspaces } = await (await refreshed).json()

    // The count is part of the copy, and it comes from the response rather than
    // from the test: `/refreshed/i` also matched the storage panel's caption
    await expect(
      page.getByText(
        `Storage refreshed for ${refreshed_workspaces} workspaces!`,
        { exact: true },
      ),
    ).toBeVisible({ timeout: 60_000 })
    await expect(reloadButton).toBeEnabled()
  })

  test("WS-08 - Reload after a delete shows the lower usage", async ({
    page,
  }) => {
    test.setTimeout(300_000)
    const name = `e2e-usage-${Date.now()}`
    const id = await ensureWorkspaceId(page, name)
    try {
      await page.goto(`/workspaces/${id}`)
      await importSampleData(page, name)

      // The page text must match the usage the Reload response carried
      const reloadUsage = async () => {
        let refreshDone = false
        const refreshed = page.waitForResponse(
          (r) => {
            if (r.url().includes("/workspaces/refresh-storage")) {
              refreshDone = true
            }
            return refreshDone
          },
          { timeout: 60_000 },
        )
        // Only the panel re-read that follows the refresh, not the page load's
        const usage = page.waitForResponse(
          (r) =>
            refreshDone &&
            r.url().endsWith("/storage-limit-alerts/usage") &&
            r.request().method() === "GET",
          { timeout: 60_000 },
        )
        await page.locator('button:has-text("Reload")').click()
        await refreshed
        const body = await (await usage).json()
        await expect(
          page.getByText(`Used: ${body.storage_usage_formatted}`),
        ).toBeVisible({ timeout: 30_000 })
        return body.storage_usage_bytes as number
      }
      await goToWorkspaces(page)
      const before = await reloadUsage()

      const deleted = await page.request.delete(`${apiUrl()}/workspace/${id}`, {
        headers: await apiHeaders(page),
      })
      expect(deleted.ok(), await deleted.text()).toBe(true)
      await page.reload()
      const after = await reloadUsage()
      expect(after).toBeLessThan(before)
    } finally {
      await page.request
        .delete(`${apiUrl()}/workspace/${id}`, {
          headers: await apiHeaders(page),
        })
        .catch(() => {})
    }
  })

  test("WS-07 - Storage refresh fires once per session", async ({ page }) => {
    // 15s + 15s of gate waits, three /users/me waits at 30s and three settles:
    // the budget has to clear their sum, or the test timeout fires first and
    // the message that names the cause is lost
    test.setTimeout(180_000)
    // Clear the gate so this test owns the session's first refresh - but wait
    // for the surrounding hook's own refresh first, or it re-writes the flag
    // after the clear. A failed one wrote nothing, so it cannot race: the flag
    // is tolerated, not required
    await page
      .waitForFunction(
        () => sessionStorage.getItem("storage-refreshed-on-login") === "true",
        undefined,
        { timeout: 15_000 },
      )
      .catch(() => {})
    await page.evaluate(() =>
      sessionStorage.removeItem("storage-refreshed-on-login"),
    )
    const refreshes: string[] = []
    page.on("request", (r) => {
      if (
        r.method() === "POST" &&
        r.url().includes("/workspaces/refresh-storage")
      ) {
        refreshes.push(r.url())
      }
    })

    const routes = ["/dashboard", "/workspaces", "/account"]
    let afterFirstRoute = 0
    for (const route of routes) {
      // Each load decides whether to refresh only after its own /users/me
      // resolves; navigating away before that cancels the decision, and the
      // count then reads 1 whether the gate is there or not
      const meSeen = page.waitForResponse(
        (r) => r.url().endsWith("/users/me") && r.request().method() === "GET",
        { timeout: 30_000 },
      )
      await page.goto(route)
      await expect(page).toHaveURL(new RegExp(`${route}$`), { timeout: 30_000 })
      await meSeen
      if (route === routes[0]) {
        // The gate is written only once the refresh POST resolves; navigating
        // away first aborts it and the next load refreshes again. It is
        // written only on success, though, so a refresh the client aborted at
        // STORAGE_REFRESH_TIMEOUT_MS writes nothing and the count below would
        // then be measuring that timeout rather than the gate
        const gated = await page
          .waitForFunction(
            () =>
              sessionStorage.getItem("storage-refreshed-on-login") === "true",
            undefined,
            { timeout: 15_000 },
          )
          .then(() => true)
          .catch(() => false)
        test.skip(
          !gated,
          "the login refresh did not succeed within STORAGE_REFRESH_TIMEOUT_MS, so the session gate was never written",
        )
      }
      // A gate that stopped holding refreshes a tick after /users/me, so give
      // the route time to issue that POST for the count to see
      await page.waitForTimeout(2_000)
      if (route === routes[0]) afterFirstRoute = refreshes.length
    }
    // Route 1 may legitimately POST twice - refreshStorageWithTimeout retries
    // an attempt that failed without aborting. What the gate promises is that
    // the later routes add nothing, not a request total
    expect(afterFirstRoute).toBeGreaterThan(0)
    expect(refreshes).toHaveLength(afterFirstRoute)
  })

  test("WS-05 - Dataview button navigates to dataview page", async ({
    page,
  }) => {
    const id = await ensureWorkspaceId(page, DATA_WS)
    await goToWorkspaces(page)
    const row = page.locator(`.MuiDataGrid-row:has-text("${DATA_WS}")`).first()
    await expect(row).toBeVisible({ timeout: 30_000 })

    await row.locator('button:has-text("Dataview")').click()
    await expect(page).toHaveURL(new RegExp(`/dataview/${id}$`), {
      timeout: 15_000,
    })
  })

  test("WS-06 - Delete workspace", async ({ page }) => {
    await goToWorkspaces(page)
    // Wait for the grid to load before checking for the row, otherwise the
    // fallback creates a duplicate workspace
    await page
      .locator(".MuiDataGrid-row")
      .first()
      .waitFor({ timeout: 30_000 })
      .catch(() => {})

    // Delete the workspace created in WS-01; create one if it isn't there
    let row = page.locator(`.MuiDataGrid-row:has-text("${WS_NAME}")`)
    if (!(await row.count())) {
      await createWorkspace(page, WS_NAME)
      row = page.locator(`.MuiDataGrid-row:has-text("${WS_NAME}")`)
    }

    await row.locator('[data-testid="DeleteIcon"]').click()
    await page.locator('[role="dialog"] [placeholder="DELETE"]').fill("DELETE")
    await page.locator('button:has-text("Delete Workspace")').click()

    await expect(
      page.locator(`.MuiDataGrid-row:has-text("${WS_NAME}")`),
    ).toHaveCount(0, { timeout: 15_000 })
  })
})

test("WS-09 - A premium user creates a new workspace", async ({ page }) => {
  skipWithoutCreds(PREMIUM_USER, "TEST_PREMIUM_EMAIL/TEST_PREMIUM_PASSWORD")
  // The assignment is mocked, so the sign-in claims no instance
  await mockPremiumAssignment(page)
  await page.route("**/users/me/premium/assign", (route) => route.abort())
  await login(page, PREMIUM_USER.email, PREMIUM_USER.password)
  const name = `e2e-ws-premium-${Date.now()}`
  try {
    await createWorkspace(page, name)
    await expect(
      page
        .locator(`.MuiDataGrid-row:has-text("${name}")`)
        .first()
        .locator('[data-field="data_usage"]'),
    ).toHaveText("0 Bytes")
  } finally {
    const id = await ensureWorkspaceId(page, name)
    await page.request.delete(`${apiUrl()}/workspace/${id}`, {
      headers: await apiHeaders(page),
    })
  }
})

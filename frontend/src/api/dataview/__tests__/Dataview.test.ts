import { describe, it, expect, jest } from "@jest/globals"

import { publicDataviewReproduceWorkflowApi } from "api/dataview/Dataview"
import axios from "utils/axios"

jest.mock("utils/axios")
const mockedAxios = axios as jest.Mocked<typeof axios>

describe("publicDataviewReproduceWorkflowApi", () => {
  it("accepts only a 200, so a 202 pending_sync answer rejects", async () => {
    mockedAxios.get.mockResolvedValue({ data: {} })

    await publicDataviewReproduceWorkflowApi(1, "0a23c6ea")

    const config = mockedAxios.get.mock.calls[0][1]
    expect(config?.validateStatus?.(200)).toBe(true)
    expect(config?.validateStatus?.(202)).toBe(false)
  })
})

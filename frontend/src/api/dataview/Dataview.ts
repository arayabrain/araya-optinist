import { stringify } from "qs"

import { WorkflowWithResultDTO } from "api/workflow/Workflow"
import { DataviewDTO, DataviewParams } from "store/slice/Dataview/DataviewType"
import axios from "utils/axios"

export const getPublicDataviewRecordsApi = async (
  params: DataviewParams,
): Promise<DataviewDTO> => {
  const paramsNew = stringify(params, { indices: false })
  const response = await axios.get(`/api/public/dataview?${paramsNew}`)
  return response.data
}

export const getDataviewRecordsApi = async (
  params: DataviewParams,
): Promise<DataviewDTO> => {
  const paramsNew = stringify(params, { indices: false })
  const response = await axios.get(`/api/dataview?${paramsNew}`)
  return response.data
}

export async function privateDataviewReproduceWorkflowApi(
  workspaceId: number,
  uid: string,
): Promise<WorkflowWithResultDTO> {
  const response = await axios.get(
    `/api/dataview/workflow/reproduce/${workspaceId}/${uid}`,
  )
  return response.data
}

export async function publicDataviewReproduceWorkflowApi(
  workspaceId: number,
  uid: string,
): Promise<WorkflowWithResultDTO> {
  // A 202 is the "not yet synced" answer: it must reject so the caller retries
  const response = await axios.get(
    `/api/public/dataview/workflow/reproduce/${workspaceId}/${uid}`,
    { validateStatus: (status) => status === 200 },
  )
  return response.data
}

export const postPublishApi = async (
  id: number,
  status: "on" | "off",
): Promise<boolean> => {
  const response = await axios.post(`/api/dataview/publish/${id}/${status}`)
  return response.data
}

export const postPublishAllApi = async (
  status: "on" | "off",
  data: number[],
): Promise<boolean> => {
  const response = await axios.post(
    `/api/dataview/multiple/publish/${status}`,
    data,
  )
  return response.data
}

export const putAttributesApi = async (
  id: number,
  data: string,
): Promise<boolean> => {
  const response = await axios.put(`/dataview/metadata/${id}`, data, {
    headers: {
      "Content-Type": "application/json",
    },
  })
  return response.data
}

export const getHiddenOutputsApi = async (id: number): Promise<string[]> => {
  const response = await axios.get(`/api/dataview/hidden_outputs/${id}`)
  return response.data
}

export const putHiddenOutputsApi = async (
  id: number,
  path: string,
  hidden: boolean,
): Promise<string[]> => {
  const response = await axios.put(`/api/dataview/hidden_outputs/${id}`, {
    path,
    hidden,
  })
  return response.data
}

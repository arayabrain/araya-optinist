import { Connection } from "reactflow"

import { TreeNodeType } from "components/Workspace/FlowChart/FlowChartNode/StructuredFileTree"
import { ALGO_NODE_STYLE } from "const/flowchart"
import {
  isHDF5InputNode,
  isMatlabInputNode,
} from "store/slice/InputNode/InputNodeUtils"
import { RootState } from "store/store"

export const STRUCTURED_HANDLE_TYPES = ["HDF5Data", "MatlabData"]

// Up to 5 handles keep the 25px pitch; more share the node's height.
const FIRST_HANDLE_TOP = 15
const LAST_HANDLE_TOP = (ALGO_NODE_STYLE.height as number) - 20

function handlePitch(count: number) {
  return Math.min(
    25,
    (LAST_HANDLE_TOP - FIRST_HANDLE_TOP) / Math.max(count - 1, 1),
  )
}

export function handleTop(i: number, count: number) {
  return FIRST_HANDLE_TOP + i * handlePitch(count)
}

export function handleHeight(count: number) {
  const gap = 2
  const percent =
    ((handlePitch(count) - gap) / (ALGO_NODE_STYLE.height as number)) * 100
  return `${Math.min(13, percent)}%`
}

export function toHandleId(nodeId: string, name: string, type: string) {
  return `${nodeId}--${name}--${type}`
}

export function getHandleType(handleId: string) {
  return handleId.split("--")[2]
}

export function getHandleNodeId(handleId: string) {
  return handleId.split("--")[0]
}

export function findDatasetShape(
  tree: TreeNodeType[] | undefined,
  path: string | undefined,
): number[] | undefined {
  if (!tree || !path) return undefined
  for (const node of tree) {
    if (node.isDir) {
      const found = findDatasetShape(node.nodes, path)
      if (found) return found
    } else if (node.path === path && node.shape) {
      return node.shape
    }
  }
  return undefined
}

// The handle advertises the single best-fit type for the rank; isRankCompatible
// is deliberately looser, so a 2D handle labelled FluoData still accepts an
// IscellData input. Rank is all the file tells us, so only 3D+ vs rest is refused.
export function handleTypeForRank(
  ndim: number | undefined,
  fallback: string,
  dataType?: string,
) {
  if (ndim == null) return fallback
  if (ndim >= 3) return "ImageData"
  if (dataType === "behavior") return "BehaviorData"
  if (ndim === 2) return "FluoData"
  return "IscellData"
}

export function isRankCompatible(
  ndim: number | undefined,
  targetType: string,
): boolean {
  if (ndim == null || targetType === "BaseData") return true
  return ndim >= 3 === (targetType === "ImageData")
}

export function selectStructuredDatasetNdim(nodeId: string) {
  return (state: RootState): number | undefined => {
    const inputNode = state.inputNode[nodeId]
    if (inputNode == null) return undefined
    if (isHDF5InputNode(inputNode)) {
      const filePath = inputNode.selectedFilePath
      const tree = filePath ? state.hdf5.trees[filePath]?.tree : undefined
      return findDatasetShape(tree, inputNode.hdf5Path)?.length
    }
    if (isMatlabInputNode(inputNode)) {
      const filePath = inputNode.selectedFilePath
      const tree = filePath ? state.matlab.trees[filePath]?.tree : undefined
      return findDatasetShape(tree, inputNode.matPath)?.length
    }
    return undefined
  }
}

export function isConnectionValid(connection: Connection, state: RootState) {
  if (connection.sourceHandle != null && connection.targetHandle != null) {
    const source = getHandleType(connection.sourceHandle)
    const target = getHandleType(connection.targetHandle)
    if (STRUCTURED_HANDLE_TYPES.includes(source)) {
      const ndim = selectStructuredDatasetNdim(
        getHandleNodeId(connection.sourceHandle),
      )(state)
      return isRankCompatible(ndim, target)
    }
    // NOTE: SpikingActivityData is the same as FluoData. Just renamed for suite2p_spike_deconv.
    if (source === "SpikingActivityData") {
      return target === "FluoData" || target === "SpikingActivityData"
    } else if (target === "BaseData" || source === "BaseData") {
      return true
    } else {
      return source === target
    }
  } else {
    return true
  }
}

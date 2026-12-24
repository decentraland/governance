import { JsonRpcProvider } from '@ethersproject/providers'
import { ethers } from 'ethers'

import { VestingStatus } from '../entities/Grant/types'
import { ErrorService } from '../services/ErrorService'
import RpcService from '../services/RpcService'
import ERC20_ABI from '../utils/contracts/abi/ERC20.abi.json'
import VESTING_ABI from '../utils/contracts/abi/vesting/vesting.json'
import VESTING_V2_ABI from '../utils/contracts/abi/vesting/vesting_v2.json'
import { ContractVersion, TopicsByVersion } from '../utils/contracts/vesting'
import { ErrorCategory } from '../utils/errorCategories'

import { ContractLog, getContractLogs } from './ContractLogs'

export type VestingLog = {
  topic: string
  timestamp: string
  amount?: number
}

export type Vesting = {
  start_at: string
  finish_at: string
  released: number
  releasable: number
  vested: number
  total: number
  address: string
  status: VestingStatus
  token: string
  cliff: string
  vestedPerPeriod: number[]
}

export type VestingWithLogs = Vesting & { logs: VestingLog[] }

// `logsFetched` tells a vesting with no logs from one whose logs were not asked for, failed or took too long
export type VestingContractRead = { vesting: VestingWithLogs; logsFetched: boolean }

export function toISOString(seconds: number) {
  return new Date(seconds * 1000).toISOString()
}

export function getVestingDates(contractStart: number, contractEndsTimestamp: number) {
  const vestingStartAt = toISOString(contractStart)
  const vestingFinishAt = toISOString(contractEndsTimestamp)
  return {
    vestingStartAt,
    vestingFinishAt,
  }
}

function toTokenAmount(value: unknown, decimals: number) {
  return Number(value) / 10 ** decimals
}

function parseContractValue(value: unknown, decimals: number) {
  return Math.round(toTokenAmount(value, decimals))
}

// A chunked scan can take minutes; it keeps running after the timeout and fills the cache for the next request
export const LOGS_TIMEOUT_MS = 3_000

function compareChainOrder(a: ContractLog, b: ContractLog) {
  return a.blockNumber - b.blockNumber || a.logIndex - b.logIndex
}

// A V1 contract emits `Released(released)` with the running total released so far, not the amount of that release
function decodeVestingLogs(logs: ContractLog[], version: ContractVersion, decimals: number) {
  const topics = TopicsByVersion[version]
  const logsData: VestingLog[] = []
  let releasedSoFar = BigInt(0)

  const chainOrderedLogs = [...logs].sort(compareChainOrder)
  chainOrderedLogs.forEach((log) => {
    const timestamp = toISOString(log.timestamp)
    switch (log.topics[0]) {
      case topics.REVOKE:
        logsData.push({ topic: topics.REVOKE, timestamp })
        break
      case topics.PAUSED:
        logsData.push({ topic: topics.PAUSED, timestamp })
        break
      case topics.UNPAUSED:
        logsData.push({ topic: topics.UNPAUSED, timestamp })
        break
      case topics.RELEASE: {
        let amount = BigInt(log.data)
        if (version === ContractVersion.V1) {
          const total = amount
          amount = total - releasedSoFar
          releasedSoFar = total
        }
        logsData.push({ topic: topics.RELEASE, timestamp, amount: toTokenAmount(amount, decimals) })
        break
      }
      default:
        break
    }
  })

  return logsData
}

// Null when the logs could not be fetched in time, which is reported here
async function getVestingContractLogs(
  vestingAddress: string,
  provider: JsonRpcProvider,
  proposalId?: string
): Promise<ContractLog[] | null> {
  const scan = getContractLogs(provider, vestingAddress).catch((error) => {
    ErrorService.report('Unable to fetch vesting contract logs', {
      proposalId,
      vestingAddress,
      error: `${error}`,
      category: ErrorCategory.Vesting,
    })
    return null
  })

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timeoutId = setTimeout(() => resolve('timeout'), LOGS_TIMEOUT_MS)
  })
  try {
    const logs = await Promise.race([scan, timeout])
    if (logs === 'timeout') {
      ErrorService.report('Timed out fetching vesting contract logs, returning the vesting without logs', {
        proposalId,
        vestingAddress,
        timeoutMs: LOGS_TIMEOUT_MS,
        category: ErrorCategory.Vesting,
      })
      return null
    }
    return logs
  } finally {
    clearTimeout(timeoutId)
  }
}

export function getInitialVestingStatus(startAt: string, finishAt: string) {
  const now = new Date()
  if (now < new Date(startAt)) {
    return VestingStatus.Pending
  }
  if (now < new Date(finishAt)) {
    return VestingStatus.InProgress
  }
  return VestingStatus.Finished
}

async function getVestingContractDataV1(
  vestingAddress: string,
  provider: ethers.providers.JsonRpcProvider
): Promise<Omit<Vesting, 'logs' | 'address'>> {
  const vestingContract = new ethers.Contract(vestingAddress, VESTING_ABI, provider)
  const contractStart = Number(await vestingContract.start())
  const contractDuration = Number(await vestingContract.duration())
  const contractCliff = Number(await vestingContract.cliff())
  const contractEndsTimestamp = contractStart + contractDuration
  const start_at = toISOString(contractStart)
  const finish_at = toISOString(contractEndsTimestamp)

  let status = getInitialVestingStatus(start_at, finish_at)
  const isRevoked = await vestingContract.revoked()
  if (isRevoked) {
    status = VestingStatus.Revoked
  }

  const tokenContractAddress = await vestingContract.token()
  const token = getTokenSymbolFromAddress(tokenContractAddress.toLowerCase())
  const decimals = getTokenDecimals(token)

  const released = parseContractValue(await vestingContract.released(), decimals)
  const releasable = parseContractValue(await vestingContract.releasableAmount(), decimals)

  const tokenContract = new ethers.Contract(tokenContractAddress, ERC20_ABI, provider)
  const total = parseContractValue(await tokenContract.balanceOf(vestingAddress), decimals) + released

  return {
    cliff: toISOString(contractCliff),
    vestedPerPeriod: [],
    ...getVestingDates(contractStart, contractEndsTimestamp),
    vested: released + releasable,
    released,
    releasable,
    total,
    token,
    status,
    start_at,
    finish_at,
  }
}

async function getVestingContractDataV2(
  vestingAddress: string,
  provider: ethers.providers.JsonRpcProvider
): Promise<Omit<Vesting, 'logs' | 'address'>> {
  const vestingContract = new ethers.Contract(vestingAddress, VESTING_V2_ABI, provider)
  const contractStart = Number(await vestingContract.getStart())
  const contractDuration = Number(await vestingContract.getPeriod())
  const contractCliff = Number(await vestingContract.getCliff()) + contractStart

  let contractEndsTimestamp = 0
  const start_at = toISOString(contractStart)
  let finish_at = ''
  if (await vestingContract.getIsLinear()) {
    contractEndsTimestamp = contractStart + contractDuration
    finish_at = toISOString(contractEndsTimestamp)
  } else {
    const periods = (await vestingContract.getVestedPerPeriod()).length || 0
    contractEndsTimestamp = contractStart + contractDuration * periods
    finish_at = toISOString(contractEndsTimestamp)
  }

  const tokenContractAddress: string = (await vestingContract.getToken()).toLowerCase()
  const token = getTokenSymbolFromAddress(tokenContractAddress)
  const decimals = getTokenDecimals(token)

  const vestedPerPeriod = ((await vestingContract.getVestedPerPeriod()) ?? []).map((amount: unknown) =>
    parseContractValue(amount, decimals)
  )

  const released = parseContractValue(await vestingContract.getReleased(), decimals)
  const releasable = parseContractValue(await vestingContract.getReleasable(), decimals)
  const total = parseContractValue(await vestingContract.getTotal(), decimals)

  let status = getInitialVestingStatus(start_at, finish_at)
  const isRevoked = await vestingContract.getIsRevoked()
  if (isRevoked) {
    status = VestingStatus.Revoked
  } else {
    const isPaused = await vestingContract.paused()
    if (isPaused) {
      status = VestingStatus.Paused
    }
  }

  return {
    cliff: toISOString(contractCliff),
    vestedPerPeriod: vestedPerPeriod,
    ...getVestingDates(contractStart, contractEndsTimestamp),
    vested: released + releasable,
    released,
    releasable,
    total,
    token,
    status,
    start_at,
    finish_at,
  }
}

export function sortByTimestamp(a: VestingLog, b: VestingLog) {
  return new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
}

export async function getVestingWithLogsFromAlchemy(
  vestingAddress: string,
  proposalId?: string | undefined,
  includeLogs = true
): Promise<VestingContractRead> {
  const provider = RpcService.getMainnetProvider()
  let data: Omit<Vesting, 'logs' | 'address'>
  let version: ContractVersion
  try {
    data = await getVestingContractDataV2(vestingAddress, provider)
    version = ContractVersion.V2
  } catch (errorV2) {
    try {
      data = await getVestingContractDataV1(vestingAddress, provider)
      version = ContractVersion.V1
    } catch (errorV1) {
      ErrorService.report('Unable to fetch vesting contract data from alchemy', {
        vestingAddress,
        proposalId,
        errorV2: `${errorV2}`,
        errorV1: `${errorV1}`,
        category: ErrorCategory.Vesting,
      })
      throw errorV1
    }
  }

  const contractLogs = includeLogs ? await getVestingContractLogs(vestingAddress, provider, proposalId) : null
  const logs = decodeVestingLogs(contractLogs ?? [], version, getTokenDecimals(data.token))
  return {
    vesting: { ...data, logs: logs.sort(sortByTimestamp), address: vestingAddress },
    logsFetched: contractLogs !== null,
  }
}

export const DEFAULT_TOKEN_DECIMALS = 18
const TOKEN_DECIMALS: Record<string, number> = { USDC: 6, USDT: 6 }

export function getTokenDecimals(symbol: string) {
  return TOKEN_DECIMALS[symbol] ?? DEFAULT_TOKEN_DECIMALS
}

export function getTokenSymbolFromAddress(tokenAddress: string) {
  switch (tokenAddress) {
    case '0x0f5d2fb29fb7d3cfee444a200298f468908cc942':
      return 'MANA'
    case '0x7d1afa7b718fb893db30a3abc0cfc608aacfebb0':
      return 'MATIC'
    case '0x6b175474e89094c44da98b954eedeac495271d0f':
      return 'DAI'
    case '0xdac17f958d2ee523a2206206994597c13d831ec7':
      return 'USDT'
    case '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48':
      return 'USDC'
    case '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2':
      return 'WETH'
    default:
      console.log(`Unable to parse token contract address: ${tokenAddress}`)
      return 'ETH'
  }
}

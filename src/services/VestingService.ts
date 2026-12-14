import {
  Vesting,
  VestingLog,
  VestingWithLogs,
  getInitialVestingStatus,
  getTokenSymbolFromAddress,
  getVestingDates,
  getVestingWithLogsFromAlchemy,
  sortByTimestamp,
  toISOString,
} from '../clients/VestingData'
import { SubgraphVesting } from '../clients/VestingSubgraphTypes'
import { VestingsSubgraph } from '../clients/VestingsSubgraph'
import { VestingStatus } from '../entities/Grant/types'
import { ContractVersion, TopicsByVersion, normalizeVestingAddress } from '../utils/contracts/vesting'
import Time from '../utils/date/Time'
import { ErrorCategory } from '../utils/errorCategories'
import logger from '../utils/logger'

import CacheService, { TTL_1_HS } from './CacheService'
import { ErrorService, serializeError } from './ErrorService'

export const MAX_CONCURRENT_VESTING_FALLBACKS = 5

const ALL_VESTINGS_CACHE_KEY = 'vesting-subgraph-data'
// After the list of all vestings fails to load, the subgraph is not asked for it again for this long. Requests
// in between get the previous list, or the same failure when there is none.
export const ALL_VESTINGS_RETRY_AFTER = Time.Minute
// The lists are read on request paths, so a subgraph outage fails every request: it is reported this often at
// most, per process, and logged the rest of the time.
export const SUBGRAPH_LIST_FAILURE_REPORT_INTERVAL = Time.Hour

// Per process. The last list of all vestings that loaded outlives its cache entry, to be served while the
// subgraph is failing: a list that is some hours old is close to the truth, and an empty one is not.
let lastAllVestings: { vestings: VestingWithLogs[]; fetchedAt: number } | undefined
let allVestingsFailure: { error: Error; at: number } | undefined
let listFailureReportedAt: number | undefined

// For tests, which fail the subgraph many times in one process.
export function resetVestingSubgraphState() {
  lastAllVestings = undefined
  allVestingsFailure = undefined
  listFailureReportedAt = undefined
  CacheService.remove(ALL_VESTINGS_CACHE_KEY)
}

function reportSubgraphListFailure(error: unknown, context: Record<string, unknown>) {
  const now = Date.now()
  if (listFailureReportedAt === undefined || now - listFailureReportedAt >= SUBGRAPH_LIST_FAILURE_REPORT_INTERVAL) {
    listFailureReportedAt = now
    ErrorService.report('Unable to fetch vestings list from the subgraph', {
      ...context,
      error,
      category: ErrorCategory.Vesting,
    })
  } else {
    logger.warn('Unable to fetch vestings list from the subgraph', {
      ...context,
      error: error instanceof Error ? serializeError(error) : `${error}`,
    })
  }
}

// `linear` does not tell the versions apart: a V2 contract can be linear too
function isV1Vesting(vestingData: SubgraphVesting) {
  return Number(vestingData.version) === 1
}

// Subgraph deployment QmV6EB6uq5548oCdcjYU3pz1jLwwkSoKUg6DY5dZrAgvTN stores a V1 release's running total as its
// amount. Remove this once the subgraph stores per-release amounts, or they get subtracted twice.
function getReleaseAmounts(vestingData: SubgraphVesting) {
  const releases = vestingData.releaseLogs
    .map((releaseLog) => ({ timestamp: Number(releaseLog.timestamp), amount: Number(releaseLog.amount) }))
    .sort((a, b) => a.timestamp - b.timestamp)
  if (!isV1Vesting(vestingData)) {
    return releases
  }

  let releasedSoFar = 0
  return releases.map(({ timestamp, amount: total }) => {
    if (total < releasedSoFar) {
      ErrorService.report('V1 vesting release logs are not running totals', {
        vestingAddress: vestingData.id,
        category: ErrorCategory.Vesting,
      })
    }
    const amount = total - releasedSoFar
    releasedSoFar = total
    return { timestamp, amount }
  })
}

function getReleased(vestingData: SubgraphVesting) {
  if (!isV1Vesting(vestingData)) {
    return Number(vestingData.released)
  }
  return vestingData.releaseLogs.reduce((released, releaseLog) => Math.max(released, Number(releaseLog.amount)), 0)
}

export class VestingService {
  /**
   * Every vesting the subgraph indexes. When the subgraph fails, the failure is reported and the last list that
   * loaded is returned instead; with no earlier list (the process started during the outage) it throws. It never
   * answers a failure with an empty list, which callers could not tell from "there are no vestings".
   */
  static async getAllVestings(): Promise<VestingWithLogs[]> {
    const cachedData = CacheService.get<VestingWithLogs[]>(ALL_VESTINGS_CACHE_KEY)
    if (cachedData) {
      return cachedData
    }
    if (allVestingsFailure && Date.now() - allVestingsFailure.at < ALL_VESTINGS_RETRY_AFTER) {
      throw allVestingsFailure.error
    }

    try {
      const vestingsData = await VestingsSubgraph.get().getVestings()
      const sortedVestings = vestingsData
        .map((data) => this.parseSubgraphVesting(data))
        .sort((a, b) => this.sortVestingsByDate(a, b))
      CacheService.set(ALL_VESTINGS_CACHE_KEY, sortedVestings, TTL_1_HS)
      lastAllVestings = { vestings: sortedVestings, fetchedAt: Date.now() }
      allVestingsFailure = undefined
      return sortedVestings
    } catch (error) {
      const now = Date.now()
      reportSubgraphListFailure(error, {
        servedStaleList: !!lastAllVestings,
        staleForMinutes: lastAllVestings && Math.round((now - lastAllVestings.fetchedAt) / Time.Minute),
      })
      if (lastAllVestings) {
        CacheService.set(ALL_VESTINGS_CACHE_KEY, lastAllVestings.vestings, ALL_VESTINGS_RETRY_AFTER / Time.Second)
        return lastAllVestings.vestings
      }
      allVestingsFailure = { error: new Error('Unable to load vestings from the subgraph', { cause: error }), at: now }
      throw allVestingsFailure.error
    }
  }

  /**
   * The vestings at the given addresses, from the subgraph where it indexes them and from the contracts otherwise.
   * A failing subgraph is reported and every address is then read from its contract, so the result stays complete.
   */
  static async getVestings(addresses: string[]): Promise<VestingWithLogs[]> {
    if (!addresses?.length) return []

    const input = [...new Set(addresses.map(normalizeVestingAddress))]

    let sg: SubgraphVesting[] = []
    try {
      sg = await VestingsSubgraph.get().getVestings(input)
    } catch (error) {
      reportSubgraphListFailure(error, { addresses: input.length })
    }
    const sgById = new Map(sg.map((v) => [v.id.toLowerCase(), v]))
    const missing = input.filter((a) => !sgById.has(a))

    // Straight to the contract: the subgraph has just answered, or failed, for these addresses. Asking it again
    // one by one would repeat the same query, and during an outage report once per address.
    const fallback: Array<VestingWithLogs | null> = []
    for (let index = 0; index < missing.length; index += MAX_CONCURRENT_VESTING_FALLBACKS) {
      const batch = missing.slice(index, index + MAX_CONCURRENT_VESTING_FALLBACKS)
      const results = await Promise.all(
        batch.map((address) => getVestingWithLogsFromAlchemy(address).catch(() => null))
      )
      fallback.push(...results)
    }
    const okFallback = fallback.filter((x): x is VestingWithLogs => x !== null)

    const parsedFromSubgraph = sg.map(this.parseSubgraphVesting)
    return [...parsedFromSubgraph, ...okFallback].sort(this.sortVestingsByDate)
  }

  static async getVestingsWithRecentlyEndedCliffs(): Promise<VestingWithLogs[]> {
    const vestingsData = await VestingsSubgraph.get().getVestingsWithRecentlyEndedCliffs()
    return vestingsData.map(this.parseSubgraphVesting)
  }

  static async getVestingWithLogs(
    vestingAddress: string | null | undefined,
    proposalId?: string,
    { includeLogs = true }: { includeLogs?: boolean } = {}
  ): Promise<VestingWithLogs> {
    vestingAddress = vestingAddress?.trim() ? normalizeVestingAddress(vestingAddress) : undefined
    if (!vestingAddress) {
      throw new Error('Unable to fetch vesting data for empty contract address')
    }

    const fromSubgraph = await this.getVestingWithLogsFromSubgraph(vestingAddress, proposalId)
    return fromSubgraph ?? (await getVestingWithLogsFromAlchemy(vestingAddress, proposalId, includeLogs))
  }

  // Null tells the caller to read the contract instead. Only a failing subgraph is reported: a vesting it does not
  // index (like the DAO's own) is expected, and the contract read covers it.
  private static async getVestingWithLogsFromSubgraph(
    vestingAddress: string,
    proposalId?: string
  ): Promise<VestingWithLogs | null> {
    let subgraphVesting: SubgraphVesting | null
    try {
      subgraphVesting = await VestingsSubgraph.get().getVesting(vestingAddress)
    } catch (error) {
      ErrorService.report('Unable to fetch vestings subgraph data', {
        error,
        vestingAddress,
        proposalId,
        category: ErrorCategory.Vesting,
      })
      return null
    }
    if (!subgraphVesting) {
      return null
    }

    try {
      return this.parseSubgraphVesting(subgraphVesting)
    } catch (error) {
      ErrorService.report('Unable to parse vestings subgraph data', {
        error,
        vestingAddress,
        proposalId,
        category: ErrorCategory.Vesting,
      })
      return null
    }
  }

  private static parseSubgraphVesting(vestingData: SubgraphVesting) {
    const vestingContract = VestingService.parseVestingData(vestingData)
    const logs = VestingService.parseVestingLogs(vestingData)
    return { ...vestingContract, logs }
  }

  private static parseVestingData(vestingData: SubgraphVesting): Vesting {
    const contractStart = Number(vestingData.start)
    const contractDuration = Number(vestingData.duration)
    const cliffEnd = Number(vestingData.cliff)
    const currentTime = Math.floor(Date.now() / 1000)

    const start_at = toISOString(contractStart)
    const contractEndsTimestamp = contractStart + contractDuration
    const finish_at = toISOString(contractEndsTimestamp)

    const released = getReleased(vestingData)
    const total = Number(vestingData.total)
    let vested = 0

    if (currentTime < cliffEnd) {
      // If we're before the cliff end, nothing is vested
      vested = 0
    } else if (vestingData.linear) {
      // Linear vesting after the cliff
      if (currentTime >= contractEndsTimestamp) {
        vested = total
      } else {
        const timeElapsed = currentTime - contractStart
        vested = (timeElapsed / contractDuration) * total
      }
    } else {
      // Periodic vesting after the cliff
      const periodDuration = Number(vestingData.periodDuration)
      let timeVested = currentTime - contractStart

      // Adjust for pauses (we only use the latest pause log. If unpaused, it resumes as if it'd have never been paused)
      if (vestingData.paused) {
        if (vestingData.pausedLogs && vestingData.pausedLogs.length > 0) {
          const latestPauseLog = vestingData.pausedLogs.reduce((latestLog, currentLog) => {
            return Number(currentLog.timestamp) > Number(latestLog.timestamp) ? currentLog : latestLog
          }, vestingData.pausedLogs[0])
          const pauseTimestamp = Number(latestPauseLog.timestamp)
          if (currentTime >= pauseTimestamp) {
            timeVested = pauseTimestamp - contractStart
          }
        }
      }

      const periodsCompleted = Math.floor(timeVested / periodDuration)

      // Sum vested tokens for completed periods
      for (let i = 0; i < periodsCompleted && i < vestingData.vestedPerPeriod.length; i++) {
        vested += Number(vestingData.vestedPerPeriod[i])
      }
    }

    const releasable = vested - released

    let status = getInitialVestingStatus(start_at, finish_at)
    if (vestingData.revoked) {
      status = VestingStatus.Revoked
    } else if (vestingData.paused) {
      status = VestingStatus.Paused
    }

    const token = getTokenSymbolFromAddress(vestingData.token)

    return {
      address: vestingData.id.toLowerCase(),
      cliff: toISOString(cliffEnd),
      vestedPerPeriod: vestingData.vestedPerPeriod.map(Number),
      ...getVestingDates(contractStart, contractEndsTimestamp),
      vested,
      released,
      releasable,
      total,
      token,
      status,
      start_at,
      finish_at,
    }
  }

  private static parseVestingLogs(vestingData: SubgraphVesting) {
    const version = isV1Vesting(vestingData) ? ContractVersion.V1 : ContractVersion.V2
    const topics = TopicsByVersion[version]
    const logs: VestingLog[] = []
    const parsedReleases: VestingLog[] = getReleaseAmounts(vestingData).map(({ timestamp, amount }) => {
      return {
        topic: topics.RELEASE,
        timestamp: toISOString(timestamp),
        amount,
      }
    })
    logs.push(...parsedReleases)
    const parsedPauseEvents: VestingLog[] = vestingData.pausedLogs.map((pausedLog) => {
      return {
        topic: pausedLog.eventType === 'Paused' ? topics.PAUSED : topics.UNPAUSED,
        timestamp: toISOString(Number(pausedLog.timestamp)),
      }
    })
    logs.push(...parsedPauseEvents)
    return logs.sort(sortByTimestamp)
  }

  private static sortVestingsByDate(a: VestingWithLogs, b: VestingWithLogs): number {
    if (a.logs.length === 0 && b.logs.length === 0) {
      return new Date(b.start_at).getTime() - new Date(a.start_at).getTime()
    }

    if (a.logs.length === 0) {
      return -1
    }

    if (b.logs.length === 0) {
      return 1
    }

    const aLatestLogTimestamp = new Date(a.logs[0].timestamp).getTime()
    const bLatestLogTimestamp = new Date(b.logs[0].timestamp).getTime()

    return bLatestLogTimestamp - aLatestLogTimestamp
  }
}

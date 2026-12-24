import {
  DEFAULT_TOKEN_DECIMALS,
  Vesting,
  VestingContractRead,
  VestingLog,
  VestingWithLogs,
  getInitialVestingStatus,
  getTokenDecimals,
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

import CacheService, { TTL_1_HS, TTL_5_MINS, TTL_24_HS } from './CacheService'
import { ErrorService, serializeError } from './ErrorService'

export const MAX_CONCURRENT_VESTING_FALLBACKS = 5
// How long a request waits, in all, for the contracts it has to read. Reading every vesting whose amounts the subgraph
// loses takes a few seconds; past this, each one still unread is answered with the best that is known of it.
export const CONTRACT_READS_TIMEOUT_MS = 15 * Time.Second

const ALL_VESTINGS_CACHE_KEY = 'vesting-subgraph-data'
// After the list of all vestings fails to load, the subgraph is not asked for it again for this long. Requests
// in between get the previous list, or the same failure when there is none.
export const ALL_VESTINGS_RETRY_AFTER = Time.Minute
// How old a list can be and still be served in place of one that failed to load. What it holds is computed when
// it loads (vested, releasable, status), so it drifts: past this, saying that vestings are unavailable is more
// honest than showing where they stood.
export const ALL_VESTINGS_MAX_STALE_AGE = Time.Day
// The lists are read on request paths, so a subgraph outage fails every request: each kind of failure is
// reported this often at most, per process, and logged the rest of the time.
export const SUBGRAPH_LIST_FAILURE_REPORT_INTERVAL = Time.Hour

// Each has its own hourly report: one that leaves people without data (the whole list) must not be held back by
// one that was covered by reading the contracts (a lookup by address), and a list that cannot be parsed points
// at this code rather than at the subgraph.
const SUBGRAPH_LIST_FAILURES = {
  all: 'Unable to fetch vestings list from the subgraph',
  byAddress: 'Unable to fetch vestings by address from the subgraph',
  parse: 'Unable to parse vestings list from the subgraph',
} as const
type SubgraphListFailure = keyof typeof SUBGRAPH_LIST_FAILURES

// Per process. The last list of all vestings that loaded outlives its cache entry, to be served while the
// subgraph is failing: a list that is some hours old is close to the truth, and an empty one is not.
let lastAllVestings: { vestings: VestingWithLogs[]; fetchedAt: number } | undefined
let allVestingsFailure: { error: Error; at: number } | undefined
// The load in flight, shared by every request that misses the cache while it runs.
let allVestingsLoad: Promise<VestingWithLogs[]> | undefined
const listFailureReportedAt = new Map<SubgraphListFailure, number>()

// For tests, which fail the subgraph many times in one process.
export function resetVestingSubgraphState() {
  lastAllVestings = undefined
  allVestingsFailure = undefined
  allVestingsLoad = undefined
  listFailureReportedAt.clear()
  CacheService.remove(ALL_VESTINGS_CACHE_KEY)
}

function reportSubgraphListFailure(failure: SubgraphListFailure, error: unknown, context: Record<string, unknown>) {
  const now = Date.now()
  const reportedAt = listFailureReportedAt.get(failure)
  if (reportedAt === undefined || now - reportedAt >= SUBGRAPH_LIST_FAILURE_REPORT_INTERVAL) {
    listFailureReportedAt.set(failure, now)
    ErrorService.report(SUBGRAPH_LIST_FAILURES[failure], { ...context, error, category: ErrorCategory.Vesting })
  } else {
    logger.warn(SUBGRAPH_LIST_FAILURES[failure], {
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

// The subgraph divides every amount by 10^18 and rounds it down, whatever the token. For a token with fewer decimals
// (USDC and USDT have 6) that leaves 0, so its amounts can only be read from the contract.
function hasSubgraphAmounts({ token }: Vesting) {
  return getTokenDecimals(token) === DEFAULT_TOKEN_DECIMALS
}

function getReleased(vestingData: SubgraphVesting) {
  if (!isV1Vesting(vestingData)) {
    return Number(vestingData.released)
  }
  return vestingData.releaseLogs.reduce((released, releaseLog) => Math.max(released, Number(releaseLog.amount)), 0)
}

type LastContractRead = VestingContractRead & { readAt: number }

function contractReadKey(address: string) {
  return `vesting-contract-${address}`
}

// The last time the contract was read, up to a day ago (two for a settled vesting, whose amounts do not change)
function getLastContractRead(address: string) {
  return CacheService.get<LastContractRead>(contractReadKey(address))
}

// It ended or was revoked, and everything it owed was released, so nothing is left to happen in it
function isSettled({ status, releasable }: Vesting) {
  return (status === VestingStatus.Finished || status === VestingStatus.Revoked) && releasable === 0
}

// Reading a contract takes seconds, so a settled one is read once a day, and again only for logs it did not get.
async function readContract(...args: Parameters<typeof getVestingWithLogsFromAlchemy>): Promise<VestingContractRead> {
  const [address, , includeLogs = true] = args
  const last = getLastContractRead(address)
  if (last && isSettled(last.vesting) && Date.now() - last.readAt < Time.Day && (last.logsFetched || !includeLogs)) {
    return last
  }

  const { vesting, logsFetched } = await getVestingWithLogsFromAlchemy(...args)
  if (!logsFetched && last) {
    vesting.logs = last.vesting.logs
  }
  CacheService.set<LastContractRead>(
    contractReadKey(address),
    { vesting, logsFetched, readAt: Date.now() },
    isSettled(vesting) ? 2 * TTL_24_HS : TTL_24_HS
  )
  return { vesting, logsFetched }
}

// `fresh` is false for a contract that could not be read now, and is answered as it was last read
type ContractAnswer = VestingContractRead & { fresh: boolean }

/**
 * Reads the contracts at the given addresses, waiting for them up to CONTRACT_READS_TIMEOUT_MS in all. One that is not
 * read by then, or cannot be, is answered as it was last read, and left out if it never was.
 */
async function readContracts(
  addresses: string[],
  ...options: [proposalId?: string, includeLogs?: boolean]
): Promise<Map<string, ContractAnswer>> {
  // The ones never read go first: they have nothing to fall back on if time runs out, and a retry gets to the rest
  const neverRead = addresses.filter((address) => !getLastContractRead(address))
  const pending = [...new Set([...neverRead, ...addresses])]
  const read = new Map<string, VestingContractRead>()
  let timedOut = false

  const readAll = async () => {
    // Past the deadline no other batch starts. The one in flight finishes, and the next request finds it cached.
    for (let index = 0; index < pending.length && !timedOut; index += MAX_CONCURRENT_VESTING_FALLBACKS) {
      const batch = pending.slice(index, index + MAX_CONCURRENT_VESTING_FALLBACKS)
      await Promise.all(
        batch.map((address) =>
          readContract(address, ...options).then(
            (contractRead) => read.set(address, contractRead),
            () => undefined // reported by getVestingWithLogsFromAlchemy
          )
        )
      )
    }
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timeoutId = setTimeout(() => {
      timedOut = true
      resolve()
    }, CONTRACT_READS_TIMEOUT_MS)
  })
  await Promise.race([readAll(), deadline])
  clearTimeout(timeoutId)

  if (timedOut) {
    ErrorService.report('Timed out reading vesting contracts', {
      unread: addresses.filter((address) => !read.has(address)),
      timeoutMs: CONTRACT_READS_TIMEOUT_MS,
      category: ErrorCategory.Vesting,
    })
  }

  const answers = new Map<string, ContractAnswer>()
  addresses.forEach((address) => {
    const contractRead = read.get(address)
    const answer = contractRead ?? getLastContractRead(address)
    if (answer) {
      answers.set(address, { ...answer, fresh: !!contractRead })
    }
  })

  const [, includeLogs = true] = options
  const withoutLogs = addresses.filter((address) => {
    const answer = answers.get(address)
    return includeLogs && answer && !answer.fresh && !answer.logsFetched
  })
  if (withoutLogs.length > 0) {
    logger.warn('Using the last read of vesting contracts, which is missing logs', { addresses: withoutLogs })
  }
  return answers
}

// Adds the logs that only the subgraph has. It has the right dates for them, but 0 for every amount of a vesting whose
// amounts it loses: no amount is better than a wrong one.
function addSubgraphLogs(logs: VestingLog[], subgraphLogs: VestingLog[]): VestingLog[] {
  const missing = subgraphLogs.filter(
    ({ topic, timestamp }) => !logs.some((log) => log.topic === topic && log.timestamp === timestamp)
  )
  return [...logs, ...missing.map(({ topic, timestamp }) => ({ topic, timestamp }))].sort(sortByTimestamp)
}

function getAddressesWithoutAmounts(vestings: VestingWithLogs[]) {
  return vestings.filter((vesting) => !hasSubgraphAmounts(vesting)).map(({ address }) => address)
}

/**
 * Swaps a vesting whose amounts the subgraph loses for what its contract says. When the contract could not be read, only
 * the amounts and logs come from its last read: the subgraph's dates are right and its status is newer. With no last
 * read either, the vesting keeps the subgraph's amounts, as dropping it would show its project as having no vesting.
 */
function withContractAmounts(vesting: VestingWithLogs, contracts: Map<string, ContractAnswer>): VestingWithLogs {
  if (hasSubgraphAmounts(vesting)) {
    return vesting
  }
  const contract = contracts.get(vesting.address)
  if (!contract) {
    return { ...vesting, logs: addSubgraphLogs([], vesting.logs) }
  }
  const { vested, released, releasable, total, vestedPerPeriod } = contract.vesting
  const logs = addSubgraphLogs(contract.vesting.logs, vesting.logs)
  return contract.fresh
    ? { ...contract.vesting, logs }
    : { ...vesting, vested, released, releasable, total, vestedPerPeriod, logs }
}

export class VestingService {
  /**
   * Every vesting the subgraph indexes. When loading the list fails, the failure is reported and the last list
   * that loaded is returned instead, for up to ALL_VESTINGS_MAX_STALE_AGE. With no list that recent (the process
   * started during the outage, or the outage has outlasted it) it throws. It never answers a failure with an
   * empty list, which callers could not tell from "there are no vestings".
   */
  static async getAllVestings(): Promise<VestingWithLogs[]> {
    const cachedData = CacheService.get<VestingWithLogs[]>(ALL_VESTINGS_CACHE_KEY)
    if (cachedData) {
      return cachedData
    }
    if (allVestingsFailure && Date.now() - allVestingsFailure.at < ALL_VESTINGS_RETRY_AFTER) {
      throw allVestingsFailure.error
    }
    if (!allVestingsLoad) {
      allVestingsLoad = this.loadAllVestings().finally(() => {
        allVestingsLoad = undefined
      })
    }
    return await allVestingsLoad
  }

  private static async loadAllVestings(): Promise<VestingWithLogs[]> {
    let failure: SubgraphListFailure = 'all'
    try {
      const vestingsData = await VestingsSubgraph.get().getVestings()
      // One vesting that cannot be parsed fails the list: a list with a hole in it would show that project as
      // having no vesting.
      failure = 'parse'
      const parsedVestings = vestingsData.map((data) => this.parseSubgraphVesting(data))
      const withoutAmounts = getAddressesWithoutAmounts(parsedVestings)
      const contracts = await readContracts(withoutAmounts)
      const sortedVestings = parsedVestings
        .map((vesting) => withContractAmounts(vesting, contracts))
        .sort((a, b) => this.sortVestingsByDate(a, b))
      const allRead = withoutAmounts.every((address) => {
        const contract = contracts.get(address)
        return !!contract?.fresh && contract.logsFetched
      })
      CacheService.set(ALL_VESTINGS_CACHE_KEY, sortedVestings, allRead ? TTL_1_HS : TTL_5_MINS)
      lastAllVestings = { vestings: sortedVestings, fetchedAt: Date.now() }
      allVestingsFailure = undefined
      return sortedVestings
    } catch (error) {
      const now = Date.now()
      if (lastAllVestings && now - lastAllVestings.fetchedAt > ALL_VESTINGS_MAX_STALE_AGE) {
        lastAllVestings = undefined
      }
      reportSubgraphListFailure(failure, error, {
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
   * A failing subgraph is reported and every address is then read from its contract. An address whose contract
   * cannot be read either is answered as it was last read, up to a day or two ago, and left out of the result if it
   * never was: a caller that needs every address has to compare what it gets with what it asked for.
   */
  static async getVestings(addresses: string[]): Promise<VestingWithLogs[]> {
    if (!addresses?.length) return []

    const input = [...new Set(addresses.map(normalizeVestingAddress))]

    let sg: SubgraphVesting[] = []
    try {
      sg = await VestingsSubgraph.get().getVestings(input)
    } catch (error) {
      reportSubgraphListFailure('byAddress', error, { addresses: input.length })
    }
    const sgById = new Map(sg.map((v) => [v.id.toLowerCase(), v]))
    const missing = input.filter((a) => !sgById.has(a))

    // Straight to the contract: the subgraph has just answered, or failed, for these addresses. Asking it again
    // one by one would repeat the same query, and during an outage report once per address.
    const fromSubgraph = sg.map(this.parseSubgraphVesting)
    const contracts = await readContracts([...getAddressesWithoutAmounts(fromSubgraph), ...missing])
    return [
      ...fromSubgraph.map((vesting) => withContractAmounts(vesting, contracts)),
      ...missing.flatMap((address) => contracts.get(address)?.vesting ?? []),
    ].sort(this.sortVestingsByDate)
  }

  static async getVestingsWithRecentlyEndedCliffs(): Promise<VestingWithLogs[]> {
    const vestingsData = await VestingsSubgraph.get().getVestingsWithRecentlyEndedCliffs()
    return vestingsData.map(this.parseSubgraphVesting)
  }

  /**
   * The vesting at the given address, from the subgraph or, where it does not have it, from its contract. When neither
   * can be read it throws, unless `allowStale` accepts the contract as it was last read. That is fine to show, but not
   * to save: its status can be a day or two old, and older than the one already stored.
   */
  static async getVestingWithLogs(
    vestingAddress: string | null | undefined,
    proposalId?: string,
    { includeLogs = true, allowStale = false }: { includeLogs?: boolean; allowStale?: boolean } = {}
  ): Promise<VestingWithLogs> {
    vestingAddress = vestingAddress?.trim() ? normalizeVestingAddress(vestingAddress) : undefined
    if (!vestingAddress) {
      throw new Error('Unable to fetch vesting data for empty contract address')
    }

    const fromSubgraph = await this.getVestingWithLogsFromSubgraph(vestingAddress, proposalId)
    if (fromSubgraph && hasSubgraphAmounts(fromSubgraph)) {
      return fromSubgraph
    }
    const contracts = await readContracts([vestingAddress], proposalId, includeLogs)
    if (fromSubgraph) {
      return withContractAmounts(fromSubgraph, contracts)
    }
    const contract = contracts.get(vestingAddress)
    if (!contract || !(contract.fresh || allowStale)) {
      throw new Error(`Unable to read the vesting contract at ${vestingAddress}`)
    }
    return contract.vesting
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

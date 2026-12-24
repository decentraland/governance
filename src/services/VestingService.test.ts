import * as VestingData from '../clients/VestingData'
import { VestingWithLogs, toISOString } from '../clients/VestingData'
import { SubgraphVesting } from '../clients/VestingSubgraphTypes'
import { VestingsSubgraph } from '../clients/VestingsSubgraph'
import { VestingStatus } from '../entities/Grant/types'
import { ContractVersion, TopicsByVersion } from '../utils/contracts/vesting'
import Time from '../utils/date/Time'
import logger from '../utils/logger'

import CacheService from './CacheService'
import { ErrorService } from './ErrorService'
import {
  ALL_VESTINGS_MAX_STALE_AGE,
  ALL_VESTINGS_RETRY_AFTER,
  CONTRACT_READS_TIMEOUT_MS,
  MAX_CONCURRENT_VESTING_FALLBACKS,
  SUBGRAPH_LIST_FAILURE_REPORT_INTERVAL,
  VestingService,
  resetVestingSubgraphState,
} from './VestingService'

const VESTING_ADDRESS = '0x1111111111111111111111111111111111111111'
const OTHER_ADDRESS = '0x2222222222222222222222222222222222222222'
const DAY = 24 * 60 * 60

const now = Math.floor(Date.now() / 1000)

// A vesting that started 100 days ago and runs for 200, so "now" sits halfway through it.
function subgraphVesting(overrides: Partial<SubgraphVesting> = {}): SubgraphVesting {
  return {
    id: VESTING_ADDRESS,
    version: 2,
    duration: String(200 * DAY),
    cliff: String(now - 90 * DAY),
    beneficiary: '0x3333333333333333333333333333333333333333',
    revoked: false,
    revocable: true,
    released: '0',
    start: String(now - 100 * DAY),
    periodDuration: String(30 * DAY),
    vestedPerPeriod: ['100', '100', '100', '100', '100', '100'],
    paused: false,
    pausable: true,
    stop: '0',
    linear: false,
    token: '0x0f5d2fb29fb7d3cfee444a200298f468908cc942',
    owner: '0x4444444444444444444444444444444444444444',
    total: '600',
    releaseLogs: [],
    pausedLogs: [],
    revokeTimestamp: BigInt(0),
    ...overrides,
  }
}

// What reading a contract resolves to.
function contractRead(vesting: Partial<VestingWithLogs> = {}, logsFetched = true): VestingData.VestingContractRead {
  return { vesting: { logs: [], ...vesting } as VestingWithLogs, logsFetched }
}

// parseSubgraphVesting is private; this is the thinnest public route to it, since it only maps.
async function parse(vesting: SubgraphVesting) {
  jest
    .spyOn(VestingsSubgraph, 'get')
    .mockReturnValue({ getVestingsWithRecentlyEndedCliffs: jest.fn().mockResolvedValue([vesting]) } as never)
  const [parsed] = await VestingService.getVestingsWithRecentlyEndedCliffs()
  return parsed
}

describe('VestingService', () => {
  // What was read from a contract is kept across requests, so it would be across tests too.
  beforeEach(() => CacheService.flush())

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('when the cliff has not been reached yet', () => {
    it('should report nothing as vested, however much time has passed', async () => {
      const parsed = await parse(subgraphVesting({ cliff: String(now + 10 * DAY) }))
      expect(parsed.vested).toBe(0)
    })

    it('should still owe nothing, since nothing has vested', async () => {
      const parsed = await parse(subgraphVesting({ cliff: String(now + 10 * DAY) }))
      expect(parsed.releasable).toBe(0)
    })
  })

  describe('when the vesting is linear and past its cliff', () => {
    it('should vest in proportion to the time elapsed', async () => {
      const parsed = await parse(subgraphVesting({ linear: true }))
      expect(Math.round(parsed.vested)).toBe(300)
    })

    // Past the end the proportion would exceed one, so it is capped rather than over-vesting.
    it('should stop at the total once the contract has finished', async () => {
      const parsed = await parse(
        subgraphVesting({ linear: true, start: String(now - 300 * DAY), cliff: String(now - 290 * DAY) })
      )
      expect(parsed.vested).toBe(600)
    })
  })

  describe('when the vesting is periodic', () => {
    // Three whole 30-day periods have completed in the 100 days since it started.
    it('should vest only the periods that have completed', async () => {
      const parsed = await parse(subgraphVesting())
      expect(parsed.vested).toBe(300)
    })

    it('should not vest beyond the periods it was given', async () => {
      const parsed = await parse(subgraphVesting({ vestedPerPeriod: ['100', '100'] }))
      expect(parsed.vested).toBe(200)
    })

    it('should subtract what has already been released', async () => {
      const parsed = await parse(subgraphVesting({ released: '120' }))
      expect(parsed.releasable).toBe(180)
    })
  })

  // Pausing freezes the clock, so a paused contract must not keep vesting while it is stopped.
  describe('when a periodic vesting is paused', () => {
    const pausedAt = String(now - 50 * DAY)

    it('should count only the periods completed before the pause', async () => {
      const parsed = await parse(
        subgraphVesting({ paused: true, pausedLogs: [{ timestamp: pausedAt, eventType: 'Paused' }] as never })
      )
      expect(parsed.vested).toBe(100)
    })

    it('should take the latest pause when several are recorded', async () => {
      const parsed = await parse(
        subgraphVesting({
          paused: true,
          pausedLogs: [
            { timestamp: String(now - 80 * DAY), eventType: 'Paused' },
            { timestamp: pausedAt, eventType: 'Paused' },
          ] as never,
        })
      )
      expect(parsed.vested).toBe(100)
    })

    it('should keep vesting normally when it carries no pause log', async () => {
      const parsed = await parse(subgraphVesting({ paused: true }))
      expect(parsed.vested).toBe(300)
    })
  })

  describe('when reporting the status', () => {
    it('should report a running vesting as in progress', async () => {
      const parsed = await parse(subgraphVesting())
      expect(parsed.status).toBe(VestingStatus.InProgress)
    })

    it('should report a paused vesting as paused', async () => {
      const parsed = await parse(subgraphVesting({ paused: true }))
      expect(parsed.status).toBe(VestingStatus.Paused)
    })

    // Revocation is terminal, so it wins over a pause that is also set.
    it('should report a revoked vesting as revoked even when it is also paused', async () => {
      const parsed = await parse(subgraphVesting({ revoked: true, paused: true }))
      expect(parsed.status).toBe(VestingStatus.Revoked)
    })
  })

  describe('when parsing the logs', () => {
    it('should return them newest first regardless of the order they arrive in', async () => {
      const parsed = await parse(
        subgraphVesting({
          releaseLogs: [
            { timestamp: String(now - 10 * DAY), amount: '50' },
            { timestamp: String(now - 80 * DAY), amount: '20' },
          ] as never,
          pausedLogs: [{ timestamp: String(now - 40 * DAY), eventType: 'Paused' }] as never,
        })
      )
      const timestamps = parsed.logs.map((log) => new Date(log.timestamp).getTime())
      expect(timestamps).toEqual([...timestamps].sort((a, b) => b - a))
    })

    it('should include both the releases and the pause events', async () => {
      const parsed = await parse(
        subgraphVesting({
          releaseLogs: [{ timestamp: String(now - 10 * DAY), amount: '50' }] as never,
          pausedLogs: [{ timestamp: String(now - 40 * DAY), eventType: 'Paused' }] as never,
        })
      )
      expect(parsed.logs).toHaveLength(2)
    })

    it('should distinguish a pause from an unpause', async () => {
      const parsed = await parse(
        subgraphVesting({
          pausedLogs: [
            { timestamp: String(now - 40 * DAY), eventType: 'Paused' },
            { timestamp: String(now - 20 * DAY), eventType: 'Unpaused' },
          ] as never,
        })
      )
      expect(parsed.logs[0].topic).not.toBe(parsed.logs[1].topic)
    })
  })

  describe('when the vesting is a V1 contract', () => {
    const v1Vesting = () =>
      subgraphVesting({
        version: 1,
        linear: true,
        released: '600',
        releaseLogs: [
          { timestamp: String(now - 30 * DAY), amount: '250' },
          { timestamp: String(now - 90 * DAY), amount: '100' },
          { timestamp: String(now - 10 * DAY), amount: '250' },
        ] as never,
      })

    it('should report the amount of each release rather than the running total', async () => {
      const parsed = await parse(v1Vesting())
      expect(parsed.logs.map(({ amount }) => amount)).toEqual([0, 150, 100])
    })

    it('should report the latest running total as released, and subtract only that', async () => {
      const parsed = await parse(v1Vesting())
      expect(parsed.released).toBe(250)
      expect(Math.round(parsed.releasable)).toBe(50)
    })

    it('should report release logs that are no longer running totals', async () => {
      const reportSpy = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
      await parse(
        subgraphVesting({
          version: 1,
          releaseLogs: [
            { timestamp: String(now - 90 * DAY), amount: '100' },
            { timestamp: String(now - 10 * DAY), amount: '50' },
          ] as never,
        })
      )
      expect(reportSpy).toHaveBeenCalledWith(
        'V1 vesting release logs are not running totals',
        expect.objectContaining({ vestingAddress: VESTING_ADDRESS })
      )
    })
  })

  describe('when the vesting is a linear V2 contract', () => {
    const linearV2Vesting = () =>
      subgraphVesting({
        linear: true,
        released: '300',
        releaseLogs: [
          { timestamp: String(now - 90 * DAY), amount: '100' },
          { timestamp: String(now - 10 * DAY), amount: '200' },
        ] as never,
      })

    it('should keep the amount of each release and the released amount from the subgraph', async () => {
      const parsed = await parse(linearV2Vesting())
      expect(parsed.logs.every(({ topic }) => topic === TopicsByVersion[ContractVersion.V2].RELEASE)).toBe(true)
      expect(parsed.logs.map(({ amount }) => amount)).toEqual([200, 100])
      expect(parsed.released).toBe(300)
    })
  })

  describe('VestingService.getVestings', () => {
    let fromContract: jest.SpyInstance
    let report: jest.SpyInstance

    beforeEach(() => {
      resetVestingSubgraphState()
      report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      fromContract = jest
        .spyOn(VestingData, 'getVestingWithLogsFromAlchemy')
        .mockImplementation(async (address) => contractRead({ address, logs: [], start_at: new Date().toISOString() }))
    })

    describe('when no addresses are given', () => {
      it('should return nothing without querying', async () => {
        const getVestings = jest.fn()
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVestings } as never)
        expect(await VestingService.getVestings([])).toEqual([])
        expect(getVestings).not.toHaveBeenCalled()
      })
    })

    describe('when the same address is given more than once, in mixed case', () => {
      let getVestings: jest.Mock

      beforeEach(async () => {
        getVestings = jest.fn().mockResolvedValue([])
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVestings } as never)
        await VestingService.getVestings([VESTING_ADDRESS, VESTING_ADDRESS.toUpperCase().replace('0X', '0x')])
      })

      it('should ask for it once, lowercased', () => {
        expect(getVestings).toHaveBeenCalledWith([VESTING_ADDRESS])
      })
    })

    // Two stored addresses had an uppercase "0X", which used to come out as "0x0x…".
    describe('when an address has an uppercase 0X prefix', () => {
      let getVestings: jest.Mock

      beforeEach(async () => {
        getVestings = jest.fn().mockResolvedValue([])
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVestings } as never)
        await VestingService.getVestings([VESTING_ADDRESS.toUpperCase()])
      })

      it('should ask for it lowercased, without prefixing it again', () => {
        expect(getVestings).toHaveBeenCalledWith([VESTING_ADDRESS])
      })

      it('should fall back with the lowercased address too', () => {
        expect(fromContract).toHaveBeenCalledWith(VESTING_ADDRESS)
      })
    })

    describe('when an address is missing from the subgraph', () => {
      let getVesting: jest.Mock
      let result: Awaited<ReturnType<typeof VestingService.getVestings>>

      beforeEach(async () => {
        getVesting = jest.fn()
        jest
          .spyOn(VestingsSubgraph, 'get')
          .mockReturnValue({ getVestings: jest.fn().mockResolvedValue([subgraphVesting()]), getVesting } as never)
        result = await VestingService.getVestings([VESTING_ADDRESS, OTHER_ADDRESS])
      })

      it('should read it from its contract', () => {
        expect(fromContract).toHaveBeenCalledTimes(1)
        expect(fromContract).toHaveBeenCalledWith(OTHER_ADDRESS)
      })

      it('should not ask the subgraph for it a second time', () => {
        expect(getVesting).not.toHaveBeenCalled()
      })

      it('should return both the subgraph and the contract results', () => {
        expect(result.map(({ address }) => address).sort()).toEqual([VESTING_ADDRESS, OTHER_ADDRESS])
      })

      it('should not report an error', () => {
        expect(report).not.toHaveBeenCalled()
      })
    })

    // One address failing everywhere must not lose the ones that resolved.
    describe('when the contract read also fails for an address', () => {
      let result: Awaited<ReturnType<typeof VestingService.getVestings>>

      beforeEach(async () => {
        jest
          .spyOn(VestingsSubgraph, 'get')
          .mockReturnValue({ getVestings: jest.fn().mockResolvedValue([subgraphVesting()]) } as never)
        fromContract.mockRejectedValue(new Error('nowhere to be found'))
        result = await VestingService.getVestings([VESTING_ADDRESS, OTHER_ADDRESS])
      })

      it('should drop the one that could not be resolved', () => {
        expect(result).toHaveLength(1)
      })

      it('should still return the one that could', () => {
        expect(result[0].address).toBe(VESTING_ADDRESS)
      })
    })

    // A failure used to look like "the subgraph indexes none of these", with nothing reported.
    describe('when the subgraph request fails', () => {
      const error = new Error('GraphQL request failed with status 503')
      let getVesting: jest.Mock
      let result: Awaited<ReturnType<typeof VestingService.getVestings>>

      beforeEach(async () => {
        getVesting = jest.fn()
        jest
          .spyOn(VestingsSubgraph, 'get')
          .mockReturnValue({ getVestings: jest.fn().mockRejectedValue(error), getVesting } as never)
        result = await VestingService.getVestings([VESTING_ADDRESS, OTHER_ADDRESS])
      })

      it('should report it once for the whole request', () => {
        expect(report).toHaveBeenCalledTimes(1)
        expect(report).toHaveBeenCalledWith(
          'Unable to fetch vestings by address from the subgraph',
          expect.objectContaining({ error, addresses: 2 })
        )
      })

      it('should read every address from its contract', () => {
        expect(result.map(({ address }) => address).sort()).toEqual([VESTING_ADDRESS, OTHER_ADDRESS])
      })

      it('should not ask the failing subgraph again for each address', () => {
        expect(getVesting).not.toHaveBeenCalled()
      })

      it('should only log a failure that follows within the hour', async () => {
        await VestingService.getVestings([VESTING_ADDRESS])
        expect(report).toHaveBeenCalledTimes(1)
        expect(logger.warn).toHaveBeenCalledWith(
          'Unable to fetch vestings by address from the subgraph',
          expect.objectContaining({ error: expect.objectContaining({ message: error.message }) })
        )
      })

      it('should report again once an hour has passed', async () => {
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + SUBGRAPH_LIST_FAILURE_REPORT_INTERVAL)
        await VestingService.getVestings([VESTING_ADDRESS])
        expect(report).toHaveBeenCalledTimes(2)
      })
    })

    describe('when several addresses need the fallback', () => {
      let addresses: string[]
      let activeFallbacks: number
      let maximumActiveFallbacks: number

      beforeEach(async () => {
        addresses = Array.from(
          { length: MAX_CONCURRENT_VESTING_FALLBACKS + 1 },
          (_, index) => `0x${(index + 1).toString(16).padStart(40, '0')}`
        )
        activeFallbacks = 0
        maximumActiveFallbacks = 0
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({
          getVestings: jest.fn().mockResolvedValue([]),
        } as never)
        fromContract.mockImplementation(async (address) => {
          activeFallbacks += 1
          maximumActiveFallbacks = Math.max(maximumActiveFallbacks, activeFallbacks)
          await new Promise<void>((resolve) => setImmediate(resolve))
          activeFallbacks -= 1
          return { address, logs: [], start_at: new Date().toISOString() } as never
        })

        await VestingService.getVestings(addresses)
      })

      it('should limit concurrent fallback lookups', () => {
        expect(maximumActiveFallbacks).toBe(MAX_CONCURRENT_VESTING_FALLBACKS)
      })
    })
  })

  describe('VestingService.getAllVestings', () => {
    const error = new Error('GraphQL request failed with status 503')
    let getVestings: jest.Mock
    let report: jest.SpyInstance

    beforeEach(() => {
      resetVestingSubgraphState()
      getVestings = jest.fn()
      jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVestings } as never)
      report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      resetVestingSubgraphState()
    })

    describe('when the subgraph answers', () => {
      beforeEach(() => {
        getVestings.mockResolvedValue([subgraphVesting()])
      })

      it('should return its vestings, parsed', async () => {
        expect(await VestingService.getAllVestings()).toEqual([expect.objectContaining({ address: VESTING_ADDRESS })])
      })

      it('should answer the next call from the cache', async () => {
        await VestingService.getAllVestings()
        await VestingService.getAllVestings()
        expect(getVestings).toHaveBeenCalledTimes(1)
      })
    })

    describe('when the subgraph answers that it has no vestings', () => {
      it('should return an empty list without reporting', async () => {
        getVestings.mockResolvedValue([])
        expect(await VestingService.getAllVestings()).toEqual([])
        expect(report).not.toHaveBeenCalled()
      })
    })

    // It used to return [] here, and cache it for an hour.
    describe('when the subgraph fails and no list was loaded before', () => {
      beforeEach(() => {
        getVestings.mockRejectedValue(error)
      })

      it('should throw instead of returning an empty list', async () => {
        await expect(VestingService.getAllVestings()).rejects.toThrow('Unable to load vestings from the subgraph')
      })

      it('should keep the cause', async () => {
        await expect(VestingService.getAllVestings()).rejects.toMatchObject({ cause: error })
      })

      it('should report it', async () => {
        await VestingService.getAllVestings().catch(() => undefined)
        expect(report).toHaveBeenCalledWith(
          'Unable to fetch vestings list from the subgraph',
          expect.objectContaining({ error, servedStaleList: false })
        )
      })

      it('should fail the calls right after without asking the subgraph or reporting again', async () => {
        await VestingService.getAllVestings().catch(() => undefined)
        await expect(VestingService.getAllVestings()).rejects.toThrow('Unable to load vestings from the subgraph')
        expect(getVestings).toHaveBeenCalledTimes(1)
        expect(report).toHaveBeenCalledTimes(1)
      })

      it('should ask the subgraph again after a minute, and recover', async () => {
        await VestingService.getAllVestings().catch(() => undefined)
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ALL_VESTINGS_RETRY_AFTER)
        getVestings.mockResolvedValue([subgraphVesting()])
        expect(await VestingService.getAllVestings()).toHaveLength(1)
      })
    })

    describe('when the subgraph fails after a list was loaded', () => {
      let stale: Awaited<ReturnType<typeof VestingService.getAllVestings>>
      let result: Awaited<ReturnType<typeof VestingService.getAllVestings>>

      beforeEach(async () => {
        getVestings.mockResolvedValueOnce([subgraphVesting()])
        stale = await VestingService.getAllVestings()
        // The cache entry expires after an hour; the list itself is kept.
        CacheService.remove('vesting-subgraph-data')
        getVestings.mockRejectedValue(error)
        result = await VestingService.getAllVestings()
      })

      it('should return the list it had', () => {
        expect(result).toBe(stale)
      })

      it('should report the failure, saying that an older list was served', () => {
        expect(report).toHaveBeenCalledWith(
          'Unable to fetch vestings list from the subgraph',
          expect.objectContaining({ error, servedStaleList: true, staleForMinutes: 0 })
        )
      })

      it('should not ask the subgraph again for the calls right after', async () => {
        await VestingService.getAllVestings()
        expect(getVestings).toHaveBeenCalledTimes(2)
      })
    })

    describe('when a vesting in the list cannot be parsed', () => {
      beforeEach(async () => {
        getVestings.mockResolvedValue([subgraphVesting(), { id: OTHER_ADDRESS } as SubgraphVesting])
        await VestingService.getAllVestings().catch(() => undefined)
      })

      it('should fail rather than return a list with a hole in it', async () => {
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ALL_VESTINGS_RETRY_AFTER)
        await expect(VestingService.getAllVestings()).rejects.toThrow('Unable to load vestings from the subgraph')
      })

      it('should report it as a parsing problem, not as the subgraph failing', () => {
        expect(report).toHaveBeenCalledTimes(1)
        expect(report).toHaveBeenCalledWith('Unable to parse vestings list from the subgraph', expect.anything())
      })
    })

    describe('when the list it had is more than a day old', () => {
      beforeEach(async () => {
        getVestings.mockResolvedValueOnce([subgraphVesting()])
        await VestingService.getAllVestings()
        CacheService.remove('vesting-subgraph-data')
        getVestings.mockRejectedValue(error)
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ALL_VESTINGS_MAX_STALE_AGE + 1)
      })

      it('should throw instead of serving it', async () => {
        await expect(VestingService.getAllVestings()).rejects.toThrow('Unable to load vestings from the subgraph')
      })

      it('should report that no list was served', async () => {
        await VestingService.getAllVestings().catch(() => undefined)
        expect(report).toHaveBeenCalledWith(
          'Unable to fetch vestings list from the subgraph',
          expect.objectContaining({ servedStaleList: false })
        )
      })
    })

    describe('when several requests miss the cache at once', () => {
      it('should ask the subgraph once for all of them', async () => {
        getVestings.mockImplementation(() => new Promise((resolve) => setImmediate(() => resolve([subgraphVesting()]))))
        const results = await Promise.all([
          VestingService.getAllVestings(),
          VestingService.getAllVestings(),
          VestingService.getAllVestings(),
        ])
        expect(getVestings).toHaveBeenCalledTimes(1)
        expect(results[1]).toBe(results[0])
      })

      it('should fail all of them with one report when the subgraph fails', async () => {
        getVestings.mockImplementation(() => new Promise((_, reject) => setImmediate(() => reject(error))))
        const results = await Promise.allSettled([VestingService.getAllVestings(), VestingService.getAllVestings()])
        expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
        expect(getVestings).toHaveBeenCalledTimes(1)
        expect(report).toHaveBeenCalledTimes(1)
      })
    })

    // A lookup by address that fell back to the contracts must not silence the list failing for everyone.
    describe('when a lookup by address failed and was reported within the hour', () => {
      beforeEach(async () => {
        getVestings.mockRejectedValue(error)
        jest.spyOn(VestingData, 'getVestingWithLogsFromAlchemy').mockResolvedValue(contractRead({ logs: [] }))
        await VestingService.getVestings([VESTING_ADDRESS])
        await VestingService.getAllVestings().catch(() => undefined)
      })

      it('should still report the list failing', () => {
        expect(report).toHaveBeenCalledWith('Unable to fetch vestings by address from the subgraph', expect.anything())
        expect(report).toHaveBeenCalledWith('Unable to fetch vestings list from the subgraph', expect.anything())
      })
    })
  })

  // The subgraph divides every amount by 10^18, which leaves 0 for USDC and its 6 decimals.
  describe('when the subgraph loses the amounts of a USDC vesting', () => {
    const RELEASED_AT = toISOString(now - 10 * DAY)
    const usdcVesting = (overrides: Partial<SubgraphVesting> = {}) =>
      subgraphVesting({
        version: 1,
        linear: true,
        start: String(now - 300 * DAY),
        cliff: String(now - 290 * DAY),
        token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
        total: '240000',
        releaseLogs: [{ timestamp: String(now - 10 * DAY), amount: '0' }] as never,
        ...overrides,
      })
    const mockSubgraph = (vesting: SubgraphVesting) =>
      jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({
        getVesting: jest.fn().mockResolvedValue(vesting),
        getVestings: jest.fn().mockResolvedValue([vesting, subgraphVesting({ id: OTHER_ADDRESS })]),
      } as never)
    const releaseLog = { topic: TopicsByVersion[ContractVersion.V1].RELEASE, timestamp: RELEASED_AT, amount: 240_000 }
    const contractVesting = (overrides: Partial<VestingWithLogs> = {}) =>
      ({
        address: VESTING_ADDRESS,
        token: 'USDC',
        status: VestingStatus.Finished,
        total: 240_000,
        released: 240_000,
        releasable: 0,
        logs: [releaseLog],
        ...overrides,
      } as VestingWithLogs)
    let fromContract: jest.SpyInstance
    let report: jest.SpyInstance

    beforeEach(() => {
      resetVestingSubgraphState()
      mockSubgraph(usdcVesting())
      report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
      fromContract = jest
        .spyOn(VestingData, 'getVestingWithLogsFromAlchemy')
        .mockResolvedValue(contractRead(contractVesting()))
    })

    afterEach(() => {
      jest.useRealTimers()
      resetVestingSubgraphState()
    })

    const pick = (vestings: VestingWithLogs[]) => vestings.find(({ address }) => address === VESTING_ADDRESS)
    const lookups: [string, () => Promise<VestingWithLogs | undefined>][] = [
      ['getAllVestings', async () => pick(await VestingService.getAllVestings())],
      ['getVestings', async () => pick(await VestingService.getVestings([VESTING_ADDRESS, OTHER_ADDRESS]))],
      ['getVestingWithLogs', () => VestingService.getVestingWithLogs(VESTING_ADDRESS)],
    ]
    // The list is cached for an hour, so a second load has to start from scratch.
    const later = (ms: number) => jest.spyOn(Date, 'now').mockReturnValue(Date.now() + ms)

    describe.each(lookups)('in %s', (_name, lookup) => {
      it('should take them from its contract, and read no other contract', async () => {
        expect(await lookup()).toEqual(contractVesting())
        expect(fromContract.mock.calls.map(([address]) => address)).toEqual([VESTING_ADDRESS])
      })

      it('should answer what the subgraph has, without its wrong log amounts, when the contract was never read', async () => {
        fromContract.mockRejectedValue(new Error('timeout'))
        expect(await lookup()).toMatchObject({
          status: VestingStatus.Finished,
          total: 240_000,
          logs: [{ topic: releaseLog.topic, timestamp: RELEASED_AT }],
        })
        expect((await lookup())?.logs[0]).not.toHaveProperty('amount')
      })

      it('should keep the amounts it had when the contract cannot be read again', async () => {
        await lookup()
        later(25 * Time.Hour)
        fromContract.mockRejectedValue(new Error('timeout'))
        expect(await lookup()).toMatchObject(contractVesting())
        expect(fromContract).toHaveBeenCalledTimes(2)
      })

      it('should take the status from the subgraph when the contract cannot be read again', async () => {
        fromContract.mockResolvedValueOnce(contractRead(contractVesting({ status: VestingStatus.InProgress })))
        expect((await lookup())?.status).toBe(VestingStatus.InProgress)
        later(2 * Time.Hour)
        mockSubgraph(usdcVesting({ revoked: true }))
        fromContract.mockRejectedValue(new Error('timeout'))
        expect(await lookup()).toMatchObject(contractVesting({ status: VestingStatus.Revoked }))
      })

      it('should add the releases that only the subgraph has to the logs it had', async () => {
        const olderLog = { ...releaseLog, timestamp: toISOString(now - 20 * DAY), amount: 100_000 }
        const older = contractVesting({ released: 100_000, releasable: 140_000, logs: [olderLog] })
        fromContract.mockResolvedValueOnce(contractRead(older))
        mockSubgraph(usdcVesting({ releaseLogs: [{ timestamp: String(now - 20 * DAY), amount: '0' }] as never }))
        expect((await lookup())?.logs).toEqual([olderLog])

        later(2 * Time.Hour)
        mockSubgraph(
          usdcVesting({
            releaseLogs: [
              { timestamp: String(now - 20 * DAY), amount: '0' },
              { timestamp: String(now - 10 * DAY), amount: '0' },
            ] as never,
          })
        )
        fromContract.mockResolvedValue(contractRead(contractVesting({ logs: [] }), false))
        expect(await lookup()).toEqual(
          contractVesting({ logs: [{ topic: releaseLog.topic, timestamp: RELEASED_AT }, olderLog] })
        )
      })

      it('should stop waiting for a contract read that hangs', async () => {
        jest.useFakeTimers()
        fromContract.mockReturnValue(new Promise(() => undefined))
        const answer = lookup()
        await jest.advanceTimersByTimeAsync(CONTRACT_READS_TIMEOUT_MS)
        expect(await answer).toMatchObject({ address: VESTING_ADDRESS, total: 240_000 })
        expect(report).toHaveBeenCalledWith(
          'Timed out reading vesting contracts',
          expect.objectContaining({ unread: [VESTING_ADDRESS] })
        )
        expect(jest.getTimerCount()).toBe(0)
      })

      it('should keep the release dates the subgraph has when the contract logs are missing', async () => {
        fromContract.mockResolvedValue(contractRead(contractVesting({ logs: [] }), false))
        expect(await lookup()).toEqual(contractVesting({ logs: [{ topic: releaseLog.topic, timestamp: RELEASED_AT }] }))
      })
    })

    it('should start no other batch of reads once the deadline has passed', async () => {
      jest.useFakeTimers()
      const vestings = Array.from({ length: MAX_CONCURRENT_VESTING_FALLBACKS + 1 }, (_, index) => ({
        ...usdcVesting(),
        id: `0x${String(index).padStart(40, '0')}`,
      }))
      jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVestings: async () => vestings } as never)
      let finishReads: () => void = () => undefined
      const reads = new Promise<void>((resolve) => (finishReads = resolve))
      fromContract.mockImplementation((address) => reads.then(() => contractRead(contractVesting({ address }))))

      const answer = VestingService.getAllVestings()
      await jest.advanceTimersByTimeAsync(CONTRACT_READS_TIMEOUT_MS)
      expect(await answer).toHaveLength(vestings.length)
      finishReads()
      await jest.advanceTimersByTimeAsync(0)

      expect(fromContract).toHaveBeenCalledTimes(MAX_CONCURRENT_VESTING_FALLBACKS)
    })

    it('should read it before the vestings that the subgraph does not have', async () => {
      const missing = '0x5555555555555555555555555555555555555555'
      await VestingService.getVestings([missing, VESTING_ADDRESS])
      expect(fromContract.mock.calls.map(([address]) => address)).toEqual([VESTING_ADDRESS, missing])
    })

    it('should load the list again after five minutes, not an hour, when a contract could not be read', async () => {
      fromContract.mockRejectedValueOnce(new Error('timeout'))
      expect(pick(await VestingService.getAllVestings())?.released).toBe(0)
      later(5 * Time.Minute + Time.Second)
      expect(pick(await VestingService.getAllVestings())?.released).toBe(240_000)
    })

    it('should load the list again after five minutes, not an hour, when the contract logs were missing', async () => {
      fromContract.mockResolvedValueOnce(contractRead(contractVesting({ logs: [] }), false))
      expect(pick(await VestingService.getAllVestings())?.logs[0]).not.toHaveProperty('amount')
      later(5 * Time.Minute + Time.Second)
      expect(pick(await VestingService.getAllVestings())?.logs).toEqual([releaseLog])
    })

    describe('and it is looked up again', () => {
      const lookUp = (includeLogs = true) =>
        VestingService.getVestingWithLogs(VESTING_ADDRESS, undefined, { includeLogs })

      it('should not read the contract again once everything was released', async () => {
        await lookUp()
        expect(await lookUp()).toEqual(contractVesting())
        expect(fromContract).toHaveBeenCalledTimes(1)
      })

      it.each([
        ['there are funds left to release', { released: 200_000, releasable: 40_000 }],
        ['it is still running', { status: VestingStatus.InProgress }],
      ])('should read the contract again when %s', async (_name, overrides) => {
        fromContract.mockResolvedValue(contractRead(contractVesting(overrides)))
        await lookUp()
        await lookUp()
        expect(fromContract).toHaveBeenCalledTimes(2)
      })

      it('should not read the contract again for its logs when they are not wanted', async () => {
        fromContract.mockResolvedValue(contractRead(contractVesting({ logs: [] }), false))
        await lookUp(false)
        await lookUp(false)
        expect(fromContract).toHaveBeenCalledTimes(1)
      })

      // With nothing released there is no log to miss, so an empty list looked complete.
      it.each([0, 240_000])('should read it again for logs it did not get, with %s released', async (released) => {
        fromContract.mockResolvedValueOnce(contractRead(contractVesting({ released, logs: [] }), false))
        await lookUp(false)
        expect((await lookUp()).logs).toEqual([releaseLog])
        expect(fromContract).toHaveBeenCalledTimes(2)
      })
    })
  })

  describe('when neither the subgraph nor the contract can be read', () => {
    const vesting = {
      address: VESTING_ADDRESS,
      status: VestingStatus.InProgress,
      released: 100,
      releasable: 50,
      logs: [],
    } as Partial<VestingWithLogs> as VestingWithLogs
    let fromContract: jest.SpyInstance
    let report: jest.SpyInstance

    beforeEach(() => {
      resetVestingSubgraphState()
      const fail = jest.fn().mockRejectedValue(new Error('GraphQL request failed with status 503'))
      jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVesting: fail, getVestings: fail } as never)
      report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      fromContract = jest
        .spyOn(VestingData, 'getVestingWithLogsFromAlchemy')
        .mockResolvedValueOnce(contractRead(vesting))
        .mockRejectedValue(new Error('timeout'))
    })

    afterEach(() => {
      jest.useRealTimers()
      resetVestingSubgraphState()
    })

    describe('and the contract was read before', () => {
      beforeEach(async () => {
        await VestingService.getVestingWithLogs(VESTING_ADDRESS)
      })

      it('should answer a lookup of several as they were last read, without the ones that never were', async () => {
        expect(await VestingService.getVestings([VESTING_ADDRESS, OTHER_ADDRESS])).toEqual([vesting])
      })

      it('should answer a lookup of one as it was last read when that is accepted', async () => {
        expect(await VestingService.getVestingWithLogs(VESTING_ADDRESS, undefined, { allowStale: true })).toEqual(
          vesting
        )
      })

      // The status of a project is saved from this lookup.
      it('should throw by default rather than answer with a status that can be out of date', async () => {
        await expect(VestingService.getVestingWithLogs(VESTING_ADDRESS)).rejects.toThrow(
          `Unable to read the vesting contract at ${VESTING_ADDRESS}`
        )
      })
    })

    it('should log that the logs are missing when the last read was made without them', async () => {
      fromContract.mockReset().mockResolvedValueOnce(contractRead(vesting, false))
      fromContract.mockRejectedValue(new Error('timeout'))
      await VestingService.getVestingWithLogs(VESTING_ADDRESS, undefined, { includeLogs: false })
      expect(await VestingService.getVestings([VESTING_ADDRESS])).toEqual([vesting])
      expect(logger.warn).toHaveBeenCalledWith('Using the last read of vesting contracts, which is missing logs', {
        addresses: [VESTING_ADDRESS],
      })
    })

    it('should read first the contracts that were never read, so that retries get to all of them', async () => {
      const addresses = Array.from(
        { length: 3 * MAX_CONCURRENT_VESTING_FALLBACKS },
        (_, index) => `0x${String(index).padStart(40, '0')}`
      )
      jest.useFakeTimers()
      // One batch fits before the deadline, and the next one finishes after it. The third is left for the retry.
      fromContract.mockReset().mockImplementation(async (address) => {
        await new Promise((resolve) => setTimeout(resolve, 0.6 * CONTRACT_READS_TIMEOUT_MS))
        return contractRead({ ...vesting, address })
      })
      const lookup = async () => {
        const answer = VestingService.getVestings(addresses)
        await jest.advanceTimersByTimeAsync(2 * CONTRACT_READS_TIMEOUT_MS)
        return (await answer).length
      }
      expect(await lookup()).toBe(MAX_CONCURRENT_VESTING_FALLBACKS)
      expect(await lookup()).toBe(addresses.length)
    })

    it('should throw when the contract was never read, even if an old read is accepted', async () => {
      fromContract.mockReset().mockRejectedValue(new Error('timeout'))
      await expect(VestingService.getVestingWithLogs(VESTING_ADDRESS, undefined, { allowStale: true })).rejects.toThrow(
        `Unable to read the vesting contract at ${VESTING_ADDRESS}`
      )
    })

    it.each<[string, () => Promise<unknown>, unknown]>([
      ['several', () => VestingService.getVestings([VESTING_ADDRESS]), []],
      ['one', () => VestingService.getVestingWithLogs(VESTING_ADDRESS).catch(() => 'failed'), 'failed'],
    ])('should stop waiting for a contract read that hangs in a lookup of %s', async (_name, lookup, expected) => {
      jest.useFakeTimers()
      fromContract.mockReset().mockReturnValue(new Promise(() => undefined))
      const answer = lookup()
      await jest.advanceTimersByTimeAsync(CONTRACT_READS_TIMEOUT_MS)
      expect(await answer).toEqual(expected)
      expect(report).toHaveBeenCalledWith(
        'Timed out reading vesting contracts',
        expect.objectContaining({ unread: [VESTING_ADDRESS] })
      )
      expect(jest.getTimerCount()).toBe(0)
    })
  })

  describe('VestingService.getVestingsWithRecentlyEndedCliffs', () => {
    describe('when the subgraph fails', () => {
      it('should throw, so the job reports it instead of notifying nobody', async () => {
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({
          getVestingsWithRecentlyEndedCliffs: jest.fn().mockRejectedValue(new Error('status 503')),
        } as never)
        await expect(VestingService.getVestingsWithRecentlyEndedCliffs()).rejects.toThrow('status 503')
      })
    })
  })

  describe('VestingService.getVestingWithLogs', () => {
    // ethers reads an address with an uppercase "0X" as an ENS name.
    describe('when the address has an uppercase 0X prefix', () => {
      let getVesting: jest.Mock
      let fromContract: jest.SpyInstance

      beforeEach(async () => {
        getVesting = jest.fn().mockRejectedValue(new Error('not found'))
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVesting } as never)
        jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
        fromContract = jest.spyOn(VestingData, 'getVestingWithLogsFromAlchemy').mockResolvedValue(contractRead())
        await VestingService.getVestingWithLogs(VESTING_ADDRESS.toUpperCase())
      })

      it('should look it up lowercased in the subgraph', () => {
        expect(getVesting).toHaveBeenCalledWith(VESTING_ADDRESS)
      })

      it('should read the contract with the lowercased address', () => {
        expect(fromContract).toHaveBeenCalledWith(VESTING_ADDRESS, undefined, true)
      })
    })

    describe('when the address is empty', () => {
      it('should refuse rather than query for nothing', async () => {
        await expect(VestingService.getVestingWithLogs('')).rejects.toThrow('empty contract address')
      })

      it('should refuse a null address too', async () => {
        await expect(VestingService.getVestingWithLogs(null)).rejects.toThrow('empty contract address')
      })

      it('should refuse an address made only of whitespace', async () => {
        await expect(VestingService.getVestingWithLogs('  ')).rejects.toThrow('empty contract address')
      })
    })

    // The DAO's own vesting predates the subgraph, so this is expected rather than a fault.
    describe('when the subgraph does not index the vesting', () => {
      let report: jest.SpyInstance
      let fromContract: jest.SpyInstance

      beforeEach(() => {
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVesting: jest.fn().mockResolvedValue(null) } as never)
        report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
        fromContract = jest
          .spyOn(VestingData, 'getVestingWithLogsFromAlchemy')
          .mockResolvedValue(contractRead({ address: VESTING_ADDRESS }))
      })

      it('should read it from the contract, with its logs by default', async () => {
        await VestingService.getVestingWithLogs(VESTING_ADDRESS, 'proposal-id')
        expect(fromContract).toHaveBeenCalledWith(VESTING_ADDRESS, 'proposal-id', true)
      })

      it('should skip the contract logs when they are not wanted', async () => {
        await VestingService.getVestingWithLogs(VESTING_ADDRESS, undefined, { includeLogs: false })
        expect(fromContract).toHaveBeenCalledWith(VESTING_ADDRESS, undefined, false)
      })

      it('should return what the contract has', async () => {
        expect(await VestingService.getVestingWithLogs(VESTING_ADDRESS)).toEqual({ address: VESTING_ADDRESS, logs: [] })
      })

      it('should not report an error', async () => {
        await VestingService.getVestingWithLogs(VESTING_ADDRESS)
        expect(report).not.toHaveBeenCalled()
      })
    })

    describe('when the subgraph request fails', () => {
      const error = new Error('GraphQL request failed with status 503')
      let report: jest.SpyInstance
      let fromContract: jest.SpyInstance

      beforeEach(async () => {
        jest.spyOn(VestingsSubgraph, 'get').mockReturnValue({ getVesting: jest.fn().mockRejectedValue(error) } as never)
        report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
        fromContract = jest.spyOn(VestingData, 'getVestingWithLogsFromAlchemy').mockResolvedValue(contractRead())
        await VestingService.getVestingWithLogs(VESTING_ADDRESS, 'proposal-id')
      })

      it('should report it', () => {
        expect(report).toHaveBeenCalledWith(
          'Unable to fetch vestings subgraph data',
          expect.objectContaining({ error, vestingAddress: VESTING_ADDRESS, proposalId: 'proposal-id' })
        )
      })

      it('should still read it from the contract', () => {
        expect(fromContract).toHaveBeenCalledWith(VESTING_ADDRESS, 'proposal-id', true)
      })
    })

    describe('when the subgraph returns a vesting that cannot be parsed', () => {
      let report: jest.SpyInstance
      let fromContract: jest.SpyInstance

      beforeEach(async () => {
        jest
          .spyOn(VestingsSubgraph, 'get')
          .mockReturnValue({ getVesting: jest.fn().mockResolvedValue({ id: VESTING_ADDRESS }) } as never)
        report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
        fromContract = jest.spyOn(VestingData, 'getVestingWithLogsFromAlchemy').mockResolvedValue(contractRead())
        await VestingService.getVestingWithLogs(VESTING_ADDRESS)
      })

      it('should report it', () => {
        expect(report).toHaveBeenCalledWith(
          'Unable to parse vestings subgraph data',
          expect.objectContaining({ error: expect.any(Error), vestingAddress: VESTING_ADDRESS })
        )
      })

      it('should read it from the contract instead', () => {
        expect(fromContract).toHaveBeenCalledWith(VESTING_ADDRESS, undefined, true)
      })
    })

    describe('when the subgraph has the vesting', () => {
      it('should return it parsed, without reading the contract', async () => {
        jest
          .spyOn(VestingsSubgraph, 'get')
          .mockReturnValue({ getVesting: jest.fn().mockResolvedValue(subgraphVesting()) } as never)
        const fromContract = jest.spyOn(VestingData, 'getVestingWithLogsFromAlchemy')
        const parsed = await VestingService.getVestingWithLogs(VESTING_ADDRESS)
        expect(parsed.address).toBe(VESTING_ADDRESS)
        expect(fromContract).not.toHaveBeenCalled()
      })
    })
  })
})

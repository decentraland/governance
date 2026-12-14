import Rollbar from 'rollbar'

import { ErrorService, resetThrottledReports } from '../services/ErrorService'
import logger from '../utils/logger'

import { ErrorClient } from './ErrorClient'

// Reports only go to Rollbar in production with a token.
jest.mock('../constants', () => ({
  ...jest.requireActual('../constants'),
  GOVERNANCE_API: 'https://governance.decentraland.org/api',
  DAO_ROLLBAR_TOKEN: 'test-token',
}))

describe('ErrorClient.report', () => {
  let rollbarError: jest.SpyInstance
  let loggerError: jest.SpyInstance
  let consoleError: jest.SpyInstance

  beforeEach(() => {
    resetThrottledReports()
    ;(ErrorService as unknown as { client: Rollbar | null }).client = null
    rollbarError = jest.spyOn(Rollbar.prototype, 'error').mockImplementation(() => ({ uuid: 'uuid' }))
    loggerError = jest.spyOn(logger, 'error').mockImplementation(() => undefined)
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('when a client reports a failure on the server', () => {
    const error = new TypeError('fetch failed')

    beforeEach(() => {
      ErrorClient.report('Error fetching votes', { error, space: 'snapshot.dcl.eth' })
    })

    it('should reach Rollbar', () => {
      expect(rollbarError).toHaveBeenCalledWith(
        'Error fetching votes',
        expect.objectContaining({ name: 'TypeError', message: 'fetch failed' }),
        expect.objectContaining({ title: 'Error fetching votes' })
      )
    })

    it('should not fall back to the console', () => {
      expect(consoleError).not.toHaveBeenCalled()
    })
  })

  describe('when the same failure is reported again right after', () => {
    beforeEach(() => {
      ErrorClient.report('Error fetching votes', { error: new TypeError('fetch failed') })
      ErrorClient.report('Error fetching votes', { error: new TypeError('fetch failed') })
    })

    it('should send it to Rollbar only once', () => {
      expect(rollbarError).toHaveBeenCalledTimes(1)
    })

    it('should log both', () => {
      expect(loggerError).toHaveBeenCalledTimes(2)
    })
  })
})

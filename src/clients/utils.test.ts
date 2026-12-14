import { ErrorClient } from './ErrorClient'
import { inBatches, queryGraphql, trimLastForwardSlash } from './utils'

jest.mock('./ErrorClient', () => ({
  ErrorClient: {
    report: jest.fn(),
  },
}))

describe('trimLastForwardSlash', () => {
  it('should return the string without the last forward slash', () => {
    expect(trimLastForwardSlash('https://hub.snapshot.org')).toStrictEqual('https://hub.snapshot.org')
    expect(trimLastForwardSlash('https://hub.snapshot.org/')).toStrictEqual('https://hub.snapshot.org')
    expect(trimLastForwardSlash('https://testnet.snapshot.org/')).toStrictEqual('https://testnet.snapshot.org')
    expect(trimLastForwardSlash('https://testnet.snapshot.org')).toStrictEqual('https://testnet.snapshot.org')
  })
})

describe('inBatches', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  describe('when every batch resolves', () => {
    let fetchFunction: jest.Mock

    beforeEach(() => {
      fetchFunction = jest.fn().mockResolvedValueOnce([1, 2]).mockResolvedValueOnce([3])
    })

    it('should accumulate results across batches until a short batch ends pagination', async () => {
      const result = await inBatches(fetchFunction, {}, 2)
      expect(result).toEqual([1, 2, 3])
    })
  })

  describe('when a batch rejects after earlier batches succeeded', () => {
    let fetchFunction: jest.Mock

    beforeEach(() => {
      fetchFunction = jest.fn().mockResolvedValueOnce([1, 2]).mockRejectedValueOnce(new Error('gateway 500'))
    })

    it('should return the partial results collected before the failure', async () => {
      const result = await inBatches(fetchFunction, {}, 2)
      expect(result).toEqual([1, 2])
    })

    it('should report the failure with the error itself, under the name of the function it was running', async () => {
      const fetchDelegates = (...args: unknown[]) => fetchFunction(...args)
      await inBatches(fetchDelegates, {}, 2)
      expect(ErrorClient.report).toHaveBeenCalledWith('Error while executing fetchDelegates in batches', {
        error: new Error('gateway 500'),
      })
    })

    it('should still report a function without a name', async () => {
      await inBatches((...args: unknown[]) => fetchFunction(...args), {}, 2)
      expect(ErrorClient.report).toHaveBeenCalledWith('Error while executing a query in batches', expect.anything())
    })
  })
})

describe('inBatches, when the results run past the skip limit', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('should report it under its own message, apart from a failing query', async () => {
    const fetchVotes = jest.fn(async (_params: unknown, _skip: number, batchSize: number) => Array(batchSize).fill(1))
    const result = await inBatches(fetchVotes, {}, 3000)
    expect(result).toHaveLength(6000)
    expect(ErrorClient.report).toHaveBeenCalledWith(
      'Results of mockConstructor in batches were cut at the skip limit',
      {
        error: expect.objectContaining({ message: 'mockConstructor has exceeded skip limit' }),
      }
    )
  })
})

describe('queryGraphql', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('when the server responds with an HTTP error', () => {
    let cancel: jest.SpyInstance

    beforeEach(async () => {
      const response = new Response('<html>bad gateway</html>', { status: 502 })
      cancel = jest.spyOn(response.body!, 'cancel')
      jest.spyOn(global, 'fetch').mockResolvedValue(response)
      await queryGraphql('https://subgraph.test', { query: '{ x }' }).catch(() => undefined)
    })

    // Unread, the body would keep its connection until garbage collection.
    it('should release the body it does not read', () => {
      expect(cancel).toHaveBeenCalled()
    })
  })

  // The headers arriving in time is not enough: the timeout has to cover reading the body.
  describe('when the server sends its headers and then stalls', () => {
    it('should time out', async () => {
      const stalled = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"data":'))
        },
      })
      jest.spyOn(global, 'fetch').mockResolvedValue(new Response(stalled, { status: 200 }))
      await expect(queryGraphql('https://subgraph.test', { query: '{ x }' }, 20)).rejects.toThrow(
        'timed out after 20ms'
      )
    })
  })
})

import { Server } from 'http'
import supertest from 'supertest'

import { ErrorService } from '../services/ErrorService'
import logger from '../utils/logger'

import newsletter from './newsletter'
import { createTestApp } from './testApp'

const EMAIL = 'jane@example.com'

describe('POST /api/newsletter-subscribe', () => {
  let app: Server
  let report: jest.SpyInstance
  let response: supertest.Response

  function beehiivResponds(body: unknown, status: number) {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
      )
  }

  beforeEach(() => {
    app = createTestApp(newsletter)
    report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('when Beehiiv accepts the subscription', () => {
    beforeEach(async () => {
      beehiivResponds({ data: { id: 'sub_1' } }, 201)
      response = await supertest(app).post('/api/newsletter-subscribe').send({ email: EMAIL })
    })

    it('should answer without an error', () => {
      expect(response.body.data).toEqual({ email: EMAIL, error: false, details: '' })
    })

    it('should not report anything', () => {
      expect(report).not.toHaveBeenCalled()
    })
  })

  describe('when Beehiiv rejects the subscription', () => {
    beforeEach(async () => {
      beehiivResponds({ errors: [{ message: `${EMAIL} is not allowed` }] }, 400)
      response = await supertest(app).post('/api/newsletter-subscribe').send({ email: EMAIL })
    })

    it('should tell the subscriber', () => {
      expect(response.body.data).toMatchObject({ email: EMAIL, error: true })
    })

    it('should report the failure with what Beehiiv said and its status', () => {
      expect(report).toHaveBeenCalledWith(
        'Error subscribing to newsletter',
        expect.objectContaining({ status: 400, error: expect.stringContaining('is not allowed') })
      )
    })

    it("should not pass the subscriber's email along as a field", () => {
      const [, extraInfo] = report.mock.calls[0]
      expect(Object.keys(extraInfo)).not.toContain('email')
      expect(Object.values(extraInfo)).not.toContain(EMAIL)
    })
  })

  // The whole way through ErrorService: Beehiiv quotes the address back, and it must not come out the other end.
  describe('when Beehiiv rejects the subscription and the report is really made', () => {
    let logged: jest.SpyInstance

    beforeEach(async () => {
      report.mockRestore()
      logged = jest.spyOn(logger, 'error').mockImplementation(() => undefined)
      beehiivResponds({ errors: [{ message: `${EMAIL} is not allowed` }] }, 400)
      await supertest(app).post('/api/newsletter-subscribe').send({ email: EMAIL })
    })

    it('should log it without the email address', () => {
      expect(logged).toHaveBeenCalledWith(
        'Error subscribing to newsletter',
        expect.objectContaining({ error: expect.stringContaining('<redacted email> is not allowed') })
      )
      expect(JSON.stringify(logged.mock.calls)).not.toContain(EMAIL)
    })
  })

  describe('when the email is not valid', () => {
    beforeEach(async () => {
      jest.spyOn(global, 'fetch')
      response = await supertest(app).post('/api/newsletter-subscribe').send({ email: 'not-an-email' })
    })

    it('should respond with a 400 without calling Beehiiv', () => {
      expect(response.status).toBe(400)
      expect(global.fetch).not.toHaveBeenCalled()
    })
  })
})

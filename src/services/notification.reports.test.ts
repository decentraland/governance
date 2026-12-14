import ProposalModel from '../entities/Proposal/model'
import { ProposalAttributes } from '../entities/Proposal/types'
import { ProposalCommentedEvent } from '../shared/types/events'
import { DclNotification } from '../shared/types/notifications'

import { ErrorService } from './ErrorService'
import { CoauthorService } from './coauthor'
import { DiscordService } from './discord'
import { NotificationService } from './notification'

import PushAPI = require('@pushprotocol/restapi')

jest.mock('../constants', () => ({
  ...jest.requireActual('../constants'),
  NOTIFICATIONS_SERVICE_ENABLED: true,
  DCL_NOTIFICATIONS_SERVICE_ENABLED: true,
}))

jest.mock('@pushprotocol/restapi', () => ({ payloads: { sendNotification: jest.fn() } }))

const AUTHOR = '0x1111111111111111111111111111111111111111'
const COAUTHOR = '0x2222222222222222222222222222222222222222'
const PROPOSAL = {
  id: 'proposal-1',
  title: 'A grant for Jane',
  user: AUTHOR,
  description: 'About me: I am Jane, write to jane@example.com',
  configuration: { email: 'jane@example.com', members: [{ name: 'Jane Doe' }] },
} as unknown as ProposalAttributes

function flushBackgroundTasks() {
  return new Promise((resolve) => setImmediate(resolve))
}

// What these reports are for is telling which notification failed, not who it was for or what it said.
describe('NotificationService error reports', () => {
  let report: jest.SpyInstance

  function reported() {
    return JSON.stringify(report.mock.calls)
  }

  beforeEach(() => {
    report = jest.spyOn(ErrorService, 'report').mockImplementation(() => undefined)
    NotificationService.signer = {} as never
  })

  afterEach(() => {
    jest.restoreAllMocks()
    NotificationService.signer = undefined
  })

  describe('when a push notification cannot be sent', () => {
    beforeEach(async () => {
      ;(PushAPI.payloads.sendNotification as jest.Mock).mockRejectedValue(new Error('push is down'))
      await NotificationService.sendPushNotification({
        title: 'Your proposal has a new comment',
        body: 'Someone commented on A grant for Jane',
        recipient: [AUTHOR, COAUTHOR],
        url: 'https://decentraland.org/governance/proposal/?id=proposal-1',
        customType: 4,
      } as never)
    })

    it('should report which notification it was and for how many people', () => {
      expect(report).toHaveBeenCalledWith(
        'Error sending push notification',
        expect.objectContaining({
          error: 'Error: push is down',
          customType: 4,
          recipientsCount: 2,
          url: 'https://decentraland.org/governance/proposal/?id=proposal-1',
        })
      )
    })

    it('should not report who they are or what they were told', () => {
      expect(reported()).not.toContain(AUTHOR)
      expect(reported()).not.toContain(COAUTHOR)
      expect(reported()).not.toContain('A grant for Jane')
    })
  })

  describe('when a notification for everyone cannot be sent', () => {
    it('should report it without a recipients count', async () => {
      ;(PushAPI.payloads.sendNotification as jest.Mock).mockRejectedValue(new Error('push is down'))
      await NotificationService.sendPushNotification({ title: 't', body: 'b', url: 'u', customType: 1 } as never)
      expect(report.mock.calls[0][1].recipientsCount).toBeUndefined()
    })
  })

  describe('when the Decentraland notifications cannot be sent', () => {
    const notifications: DclNotification[] = [AUTHOR, COAUTHOR].map((address) => ({
      type: 'governance_new_comment_on_proposal',
      address,
      eventKey: 'proposal-1',
      metadata: { proposalTitle: 'A grant for Jane', description: 'Someone commented' },
      timestamp: 1,
    }))

    beforeEach(async () => {
      jest.spyOn(global, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
      await NotificationService.sendDCLNotifications(notifications)
    })

    it('should report how many there were, their types and what they were about', () => {
      expect(report).toHaveBeenCalledWith(
        'Failed to send notification to DCL',
        expect.objectContaining({
          notificationsCount: 2,
          types: ['governance_new_comment_on_proposal'],
          eventKeys: ['proposal-1'],
        })
      )
    })

    it('should not report who they were for or what they said', () => {
      expect(reported()).not.toContain(AUTHOR)
      expect(reported()).not.toContain('A grant for Jane')
    })
  })

  describe('when notifying about a proposal fails', () => {
    beforeEach(async () => {
      jest.spyOn(CoauthorService, 'getAllFromProposalId').mockRejectedValue(new Error('database is down'))
      jest.spyOn(DiscordService, 'sendDirectMessages').mockImplementation(() => undefined)
      await NotificationService.pitchPassed(PROPOSAL, ['not an address'])
      NotificationService.coAuthorRequested(PROPOSAL, ['not an address'])
      NotificationService.projectProposalEnacted(PROPOSAL)
      await flushBackgroundTasks()
    })

    it('should report the proposal by its id', () => {
      expect(report).toHaveBeenCalledWith(
        'Error sending pitch passed notification',
        expect.objectContaining({ proposalId: 'proposal-1' })
      )
      expect(report).toHaveBeenCalledWith(
        'Error sending co-author request notification',
        expect.objectContaining({ proposalId: 'proposal-1' })
      )
      expect(report).toHaveBeenCalledWith(
        'Error sending proposal enacted notification',
        expect.objectContaining({ proposalId: 'proposal-1' })
      )
    })

    it('should not report the proposal itself, which holds what its author wrote', () => {
      expect(reported()).not.toContain('jane@example.com')
      expect(reported()).not.toContain('Jane Doe')
      expect(reported()).not.toContain('About me')
    })
  })

  describe.each([
    ['tender passed', () => NotificationService.tenderPassed(PROPOSAL, ['not an address'])],
    ['voting ended notification to voters', () => NotificationService.votingEndedVoters(PROPOSAL, ['not an address'])],
    ['voting ended notification to authors', () => NotificationService.authoredProposalFinished(PROPOSAL, ['no'])],
    [
      'cliff ended notification to proposal contributors',
      () =>
        NotificationService.cliffEnded([
          { ...PROPOSAL, vesting_addresses: [] },
          { ...PROPOSAL, id: 'other' },
        ]),
    ],
  ])('when the %s fails', (name, notify) => {
    beforeEach(async () => {
      jest.spyOn(DiscordService, 'sendDirectMessages').mockImplementation(() => {
        throw new Error('Discord is down')
      })
      await notify()
      await flushBackgroundTasks()
    })

    it('should report the proposal it failed for by its id, and nothing its author wrote', () => {
      expect(report).toHaveBeenCalledWith(
        expect.stringContaining(name),
        expect.objectContaining({ proposalId: 'proposal-1' })
      )
      expect(reported()).not.toContain('jane@example.com')
      expect(reported()).not.toContain('Jane Doe')
    })
  })

  describe('when notifying about a new comment fails', () => {
    const event = {
      id: 'event-1',
      address: AUTHOR,
      event_data: { proposal_id: 'proposal-1', discourse_post: { username: 'jane', cooked: 'my comment' } },
    } as unknown as ProposalCommentedEvent

    beforeEach(async () => {
      jest.spyOn(ProposalModel, 'getProposal').mockRejectedValue(new Error('database is down'))
      NotificationService.newCommentOnProposal(event)
      NotificationService.newCommentOnProjectUpdate({
        ...event,
        id: 'event-2',
        event_data: { ...event.event_data, update_id: 'update-1' },
      } as never)
      await flushBackgroundTasks()
    })

    it('should report an update comment the same way', () => {
      expect(report).toHaveBeenCalledWith(
        'Error sending notifications for new comment on project update',
        expect.objectContaining({ proposal_id: 'proposal-1', update_id: 'update-1', event_id: 'event-2' })
      )
    })

    it('should report the event by its id, not the comment', () => {
      expect(report).toHaveBeenCalledWith(
        'Error sending notifications for new comment on proposal',
        expect.objectContaining({ proposal_id: 'proposal-1', event_id: 'event-1' })
      )
      expect(reported()).not.toContain('my comment')
      expect(reported()).not.toContain('jane')
    })
  })
})

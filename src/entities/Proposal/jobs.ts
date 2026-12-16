import JobContext from 'decentraland-gatsby/dist/entities/Job/context'
import snakeCase from 'lodash/snakeCase'

import { SnapshotGraphql } from '../../clients/SnapshotGraphql'
import { DISCORD_SERVICE_ENABLED } from '../../constants'
import BidService from '../../services/BidService'
import { BudgetService } from '../../services/BudgetService'
import { DiscourseService } from '../../services/DiscourseService'
import { ErrorService } from '../../services/ErrorService'
import { ProjectService } from '../../services/ProjectService'
import { ProposalService } from '../../services/ProposalService'
import { VestingService } from '../../services/VestingService'
import { DiscordService } from '../../services/discord'
import { EventsService } from '../../services/events'
import { NotificationService } from '../../services/notification'
import { ErrorCategory } from '../../utils/errorCategories'
import { isProdEnv } from '../../utils/governanceEnvs'
import logger from '../../utils/logger'
import { withTransaction } from '../../utils/withTransaction'
import { Budget } from '../Budget/types'

import { VOTING_ENDS_SOON_MIN_REMAINING, VOTING_ENDS_SOON_WINDOW } from './constants'
import ProposalModel from './model'
import {
  ProposalVotingResult,
  ProposalWithOutcome,
  VotingOutcome,
  calculateVotingResult,
  getWinnerBiddingAndTenderingProposal,
} from './outcome'
import { ProposalAttributes, ProposalStatus, ProposalType } from './types'
import { asNumber } from './utils'

export async function activateProposals(context: JobContext) {
  const activatedProposals = await ProposalModel.activateProposals()
  if (activatedProposals > 0) {
    context.log(`Activated ${activatedProposals} proposals...`)
  }
}

function getBudgetForProposal(currentBudgets: Budget[], proposal: ProposalAttributes) {
  return currentBudgets.find((budget) => budget.start_at <= proposal.start_at && budget.finish_at > proposal.start_at)
}

function getCategoryBudget(proposal: ProposalAttributes, proposalBudget: Budget) {
  const categoryName = snakeCase(proposal.configuration.category)
  return proposalBudget.categories[categoryName]
}

function grantCanBeFunded(proposal: ProposalAttributes, proposalBudget: Budget) {
  const categoryBudget = getCategoryBudget(proposal, proposalBudget)
  const size = asNumber(proposal.configuration.size)
  return categoryBudget.allocated + size <= categoryBudget.total
}

function updateCategoryBudget(proposal: ProposalAttributes, budgetForProposal: Budget) {
  const categoryBudget = getCategoryBudget(proposal, budgetForProposal)
  const size = asNumber(proposal.configuration.size)
  categoryBudget.allocated += size
  categoryBudget.available -= size
  budgetForProposal.allocated += size
}

async function getProposalsVotingResult(proposals: ProposalAttributes[]) {
  const proposalsWithVotingResult: ProposalVotingResult[] = []
  for (const proposal of proposals) {
    const votingResult = await calculateVotingResult(proposal)
    if (!votingResult) {
      continue
    }
    proposalsWithVotingResult.push({ ...proposal, ...votingResult })
  }
  return proposalsWithVotingResult
}

type LinkedProposalGroups = {
  activeProposals: ProposalAttributes[]
  decidedLinkedProposalIds: Set<string>
}

export async function getLinkedProposalGroups(
  pendingProposals: ProposalAttributes[],
  type: ProposalType.Tender | ProposalType.Bid
): Promise<LinkedProposalGroups> {
  const linkedProposalIds = [
    ...new Set(
      pendingProposals.filter((item) => item.type === type).map((item) => item.configuration.linked_proposal_id)
    ),
  ]

  const activeProposals: ProposalAttributes[] = []
  const decidedLinkedProposalIds = new Set<string>()

  for (const linkedProposalId of linkedProposalIds) {
    const siblings = await ProposalModel.getProposalList({ type, linkedProposalId })
    // Only active siblings stand in the election. Re-judging one an earlier run already settled can
    // hand the win to a different proposal, and the rejection that would correct it is CAS'd on
    // 'active', so it cannot demote the one that already passed.
    activeProposals.push(...siblings.filter((item) => item.status === ProposalStatus.Active))
    if (siblings.some((item) => item.status === ProposalStatus.Passed || item.status === ProposalStatus.Enacted)) {
      decidedLinkedProposalIds.add(linkedProposalId)
    }
  }

  return { activeProposals, decidedLinkedProposalIds }
}

export async function getFinishableLinkedProposals(
  pendingProposals: ProposalAttributes[],
  type: ProposalType.Tender | ProposalType.Bid
) {
  const { activeProposals } = await getLinkedProposalGroups(pendingProposals, type)
  return activeProposals
}

// A group whose members did not all resolve to a voting result cannot be compared. Electing from the
// subset that did resolve can crown the wrong proposal, and that is not recoverable: the rejection of
// the real winner is CAS'd on 'active', so a later run cannot take the win back.
function getIncompleteLinkedProposalIds(
  activeProposals: ProposalAttributes[],
  proposalsWithVotingResult: ProposalVotingResult[]
) {
  const resolvedIds = new Set(proposalsWithVotingResult.map((item) => item.id))
  const incompleteLinkedProposalIds = new Set<string>()

  for (const proposal of activeProposals) {
    if (!resolvedIds.has(proposal.id)) {
      incompleteLinkedProposalIds.add(proposal.configuration.linked_proposal_id)
    }
  }

  return incompleteLinkedProposalIds
}

function hasCustomOutcome(type: ProposalType) {
  return type === ProposalType.Grant || type === ProposalType.Tender || type === ProposalType.Bid
}

function reportPendingProposalsWithoutVotingResults(
  pendingProposals: ProposalAttributes[],
  proposalsWithVotingResult: ProposalVotingResult[]
) {
  if (isProdEnv()) {
    pendingProposals.map((pendingProposal) => {
      if (
        !proposalsWithVotingResult.some(
          (proposalsWithVotingResult) => proposalsWithVotingResult.id === pendingProposal.id
        )
      ) {
        ErrorService.report('Could not find voting results for pending proposal', {
          proposalId: pendingProposal.id,
          snapshotId: pendingProposal.snapshot_id,
          type: pendingProposal.type,
          status: pendingProposal.status,
          finish_at: pendingProposal.finish_at,
          category: ErrorCategory.Job,
        })
      }
    })
  }
}

async function prepareProposalsAndBudgetsUpdates(
  pendingProposals: ProposalAttributes[],
  currentBudgets: Budget[]
): Promise<{ proposalsWithOutcome: ProposalWithOutcome[]; budgetsWithUpdates: Budget[] }> {
  const proposalsWithOutcome: ProposalWithOutcome[] = []
  const budgetsWithUpdates = [...currentBudgets]
  const tenderGroups = await getLinkedProposalGroups(pendingProposals, ProposalType.Tender)
  const bidGroups = await getLinkedProposalGroups(pendingProposals, ProposalType.Bid)
  const proposalsWithVotingResult = await getProposalsVotingResult([
    ...pendingProposals.filter((item) => item.type !== ProposalType.Tender && item.type !== ProposalType.Bid),
    ...tenderGroups.activeProposals,
    ...bidGroups.activeProposals,
  ])

  reportPendingProposalsWithoutVotingResults(pendingProposals, proposalsWithVotingResult)

  const linkedGroups = {
    [ProposalType.Tender]: tenderGroups,
    [ProposalType.Bid]: bidGroups,
  }
  const incompleteLinkedProposalIds = {
    [ProposalType.Tender]: getIncompleteLinkedProposalIds(tenderGroups.activeProposals, proposalsWithVotingResult),
    [ProposalType.Bid]: getIncompleteLinkedProposalIds(bidGroups.activeProposals, proposalsWithVotingResult),
  }

  for (const proposal of proposalsWithVotingResult) {
    switch (proposal.votingOutcome) {
      case VotingOutcome.REJECTED:
        proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.Rejected })
        break
      case VotingOutcome.FINISHED:
        proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.Finished })
        break
      case VotingOutcome.ACCEPTED:
        if (!hasCustomOutcome(proposal.type)) {
          proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.Passed })
        } else if (proposal.type === ProposalType.Tender || proposal.type === ProposalType.Bid) {
          const linkedProposalId = proposal.configuration.linked_proposal_id

          // An earlier run already elected a winner for this group, so a sibling that only becomes
          // finishable now can be rejected but never passed: passing it would leave the group with
          // two winners, and downstream that is two funded projects for one tender.
          if (linkedGroups[proposal.type].decidedLinkedProposalIds.has(linkedProposalId)) {
            proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.Rejected })
            break
          }

          // Leave the whole group active and retry on the next run rather than electing from a
          // subset. Missing results are expected here: scores are fetched one proposal at a time.
          if (incompleteLinkedProposalIds[proposal.type].has(linkedProposalId)) {
            logger.log('Deferring a linked proposal group with an incomplete voting result', {
              type: proposal.type,
              linkedProposalId,
            })
            break
          }

          const winnerProposal = getWinnerBiddingAndTenderingProposal(
            proposalsWithVotingResult,
            linkedProposalId,
            proposal.type
          )
          if (winnerProposal?.id === proposal.id) {
            proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.Passed })
          } else {
            proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.Rejected })
          }
        } else {
          const budgetForProposal = getBudgetForProposal(budgetsWithUpdates, proposal)
          if (!budgetForProposal) {
            ErrorService.report(`Unable to find quarter budget`, {
              proposalId: proposal.id,
              category: ErrorCategory.Job,
            })
            break
          }
          if (grantCanBeFunded(proposal, budgetForProposal)) {
            updateCategoryBudget(proposal, budgetForProposal)
            proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.Passed })
          } else {
            proposalsWithOutcome.push({ ...proposal, newStatus: ProposalStatus.OutOfBudget })
          }
        }
    }
  }

  return {
    proposalsWithOutcome,
    budgetsWithUpdates: budgetsWithUpdates,
  }
}

function logFinishableProposals(finishableProposals: ProposalAttributes[]) {
  if (isProdEnv()) {
    logger.log(`Finishable proposals:`)
    finishableProposals.forEach((proposal, index) => {
      console.log(`${index}: ${proposal.id} - ${proposal.title}`)
    })
  }
}

export async function finishProposal() {
  if (isProdEnv()) {
    logger.log(`Running finish proposal job...`)
  }

  try {
    const finishableProposals = await ProposalModel.getFinishableProposals()
    logFinishableProposals(finishableProposals)
    if (finishableProposals.length === 0) {
      return
    }
    logger.log(`Updating ${finishableProposals.length} proposals...`)

    const currentBudgets = await BudgetService.getBudgetsForProposals(finishableProposals)

    const { proposalsWithOutcome, budgetsWithUpdates } = await prepareProposalsAndBudgetsUpdates(
      finishableProposals,
      currentBudgets
    )

    await updateProposalsAndBudgets(proposalsWithOutcome, budgetsWithUpdates)

    await ProjectService.createProjects(proposalsWithOutcome)
    NotificationService.sendFinishProposalNotifications(proposalsWithOutcome)
    DiscourseService.commentFinishedProposals(proposalsWithOutcome)
    DiscordService.notifyFinishedProposals(proposalsWithOutcome)
    await EventsService.proposalFinished(proposalsWithOutcome)
  } catch (error) {
    ErrorService.report('Error finishing proposals', { error, category: ErrorCategory.Job })
  }
}

export async function publishBids(context: JobContext) {
  try {
    await BidService.publishBids(context)
  } catch (error) {
    ErrorService.report('Error publishing bids', { error, category: ErrorCategory.Job })
  }
}

// The proposal status changes and the budget allocations they draw against have to land together,
// which is what withTransaction provides. It also rolls back without letting a failed rollback
// replace the original error, and discards a connection whose transaction state is unknown rather
// than returning it to the pool — neither of which the hand-rolled version here did.
async function updateProposalsAndBudgets(proposalsWithOutcome: ProposalWithOutcome[], budgetsWithUpdates: Budget[]) {
  if (proposalsWithOutcome.length === 0) return

  await withTransaction(async (client) => {
    const proposalUpdateQueriesByStatus = ProposalService.getFinishProposalQueries(proposalsWithOutcome)
    const budgetUpdateQueries = BudgetService.getBudgetUpdateQueries(budgetsWithUpdates)
    const updateQueries = [...proposalUpdateQueriesByStatus, ...budgetUpdateQueries]

    await Promise.all(updateQueries.map(({ text, values }) => client.query(text, values)))
  })
}

export async function notifyCliffEndingSoon() {
  try {
    const vestings = await VestingService.getVestingsWithRecentlyEndedCliffs()
    const vestingAddresses = vestings.map((vesting) => vesting.address)
    const proposalContributors = await ProposalService.findContributorsForProposalsByVestings(vestingAddresses)
    await NotificationService.cliffEnded(proposalContributors)
  } catch (error) {
    ErrorService.report('Error notifying cliff ending soon', { error, category: ErrorCategory.Job })
  }
}

async function getVotingTally(proposal: ProposalAttributes) {
  try {
    return await SnapshotGraphql.get().getProposalTally(proposal.snapshot_id)
  } catch (error) {
    ErrorService.report('Error fetching voting tally for voting ends soon reminder', {
      proposalId: proposal.id,
      error: `${error}`,
      category: ErrorCategory.Snapshot,
    })
    return undefined
  }
}

async function remindVotingEndsSoon(proposal: ProposalAttributes) {
  try {
    await DiscordService.votingEndsSoon(proposal, await getVotingTally(proposal))
    return true
  } catch (error) {
    ErrorService.report('Error sending voting ends soon reminder to Discord', {
      proposalId: proposal.id,
      error: `${error}`,
      category: ErrorCategory.Discord,
    })
    try {
      await ProposalModel.releaseVotingEndsSoonReminder(proposal.id)
    } catch (releaseError) {
      // Left claimed, the reminder is skipped rather than retried. Missing one beats posting it twice.
      ErrorService.report('Error releasing voting ends soon reminder', {
        proposalId: proposal.id,
        error: `${releaseError}`,
        category: ErrorCategory.Job,
      })
    }
    return false
  }
}

// Reminds the governance channel once per proposal, about a day before voting closes. Nothing is
// claimed while discord is off, so turning it on later still reminds the proposals closing soon.
export async function notifyVotingEndsSoon(context: JobContext) {
  if (!DISCORD_SERVICE_ENABLED) {
    return
  }

  try {
    const proposals = await ProposalModel.claimVotingEndsSoonReminders(
      VOTING_ENDS_SOON_WINDOW,
      VOTING_ENDS_SOON_MIN_REMAINING
    )
    let reminded = 0
    for (const proposal of proposals) {
      if (await remindVotingEndsSoon(proposal)) {
        reminded++
      }
    }
    if (reminded > 0) {
      context.log(`Reminded ${reminded} proposals that voting ends soon...`)
    }
  } catch (error) {
    ErrorService.report('Error notifying voting ends soon', { error, category: ErrorCategory.Job })
  }
}

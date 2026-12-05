import { AgentType } from '../../common/enums/agent-type.enum';
import {
  SupportTicketChannel,
  SupportTicketPriority,
  SupportTicketStatus,
} from '../../common/enums/support-ticket.enum';
import { AiProposalSourceType } from '../../database/schemas/ai-action-proposal.schema';
import { AuditLogsService } from '../audit-logs/audit-logs.service';
import { ContactsService } from '../contacts/contacts.service';
import { UsersService } from '../users/users.service';
import { SupportTicketsRepository } from './support-tickets.repository';
import { SupportTicketsService } from './support-tickets.service';

describe('SupportTicketsService', () => {
  const organizationId = '66cc9bdfa847ea856c7b41d2';
  const userId = '66cc9bdfa847ea856c7b41b1';
  const customerId = '66cc9bdfa847ea856c7b41c1';
  const repository = {
    create: jest.fn(),
    findById: jest.fn(),
    findByAiActionProposalId: jest.fn(),
    update: jest.fn(),
    list: jest.fn(),
    findOpenOlderThan: jest.fn(),
  };
  const contacts = { assertActiveIds: jest.fn() };
  const users = { findById: jest.fn() };
  const audits = { create: jest.fn() };
  let service: SupportTicketsService;

  beforeEach(() => {
    jest.resetAllMocks();
    audits.create.mockResolvedValue(undefined);
    repository.create.mockImplementation(async (input: object) => ({
      toObject: () => ({ _id: 'ticket-1', ...input }),
    }));
    service = new SupportTicketsService(
      repository as unknown as SupportTicketsRepository,
      contacts as unknown as ContactsService,
      users as unknown as UsersService,
      audits as unknown as AuditLogsService,
    );
  });

  it('creates an AI-proposed ticket once per proposal, on the call channel', async () => {
    repository.findByAiActionProposalId.mockResolvedValueOnce(null);
    const trace = {
      aiActionProposalId: 'proposal-1',
      proposedByAgent: { id: 'a1', name: 'Support Agent', type: AgentType.SUPPORT },
      source: { type: AiProposalSourceType.CALL_TRANSCRIPT, id: 'RE1' },
    };

    const created = await service.createFromAiProposal(
      organizationId,
      userId,
      {
        subject: 'Invoice charged twice',
        description: 'Charged twice in October.',
        priority: SupportTicketPriority.HIGH,
        customerId,
      },
      trace,
    );

    expect(contacts.assertActiveIds).toHaveBeenCalledWith(organizationId, [customerId]);
    expect(repository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId,
        subject: 'Invoice charged twice',
        priority: SupportTicketPriority.HIGH,
        status: SupportTicketStatus.OPEN,
        channel: SupportTicketChannel.PHONE,
        contactId: customerId,
        aiActionProposalId: 'proposal-1',
        ticketNumber: expect.stringMatching(/^TCK-\d{8}-[0-9A-F]{6}$/),
      }),
    );
    expect(created).toMatchObject({ id: 'ticket-1', customerId, status: 'OPEN' });

    // A retried execution returns the same ticket instead of a second one.
    repository.findByAiActionProposalId.mockResolvedValueOnce({
      _id: 'ticket-1',
      subject: 'Invoice charged twice',
    });
    const again = await service.createFromAiProposal(
      organizationId,
      userId,
      { subject: 'Invoice charged twice', description: 'x' },
      trace,
    );
    expect(again.id).toBe('ticket-1');
    expect(repository.create).toHaveBeenCalledTimes(1);
  });

  it('stamps resolvedAt when a ticket is resolved', async () => {
    repository.findById.mockResolvedValue({
      _id: 'ticket-1',
      status: SupportTicketStatus.OPEN,
    });
    repository.update.mockImplementation(async (_o, _i, update) => ({
      _id: 'ticket-1',
      ...update,
    }));

    await service.update(organizationId, userId, 'ticket-1', {
      status: SupportTicketStatus.RESOLVED,
      resolutionNote: 'Refund issued.',
    });

    expect(repository.update).toHaveBeenCalledWith(
      organizationId,
      'ticket-1',
      expect.objectContaining({
        status: SupportTicketStatus.RESOLVED,
        resolutionNote: 'Refund issued.',
        resolvedAt: expect.any(Date),
        statusChangedAt: expect.any(Date),
      }),
    );
  });

  it('refuses an assignee from another organization', async () => {
    users.findById.mockResolvedValue({ organizationId: 'other-org' });
    await expect(
      service.create(organizationId, userId, {
        subject: 'Broken login',
        description: 'Customer cannot log in.',
        assignedToUserId: '66cc9bdfa847ea856c7b41b9',
      }),
    ).rejects.toThrow('assignedToUserId must belong to this organization');
    expect(repository.create).not.toHaveBeenCalled();
  });
});

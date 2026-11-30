/** Customer-support tickets an organization keeps for its own customers. */
export enum SupportTicketStatus {
  OPEN = 'OPEN',
  IN_PROGRESS = 'IN_PROGRESS',
  WAITING_ON_CUSTOMER = 'WAITING_ON_CUSTOMER',
  RESOLVED = 'RESOLVED',
  CLOSED = 'CLOSED',
}

export enum SupportTicketPriority {
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  URGENT = 'URGENT',
}

export enum SupportTicketChannel {
  PHONE = 'PHONE',
  MEETING = 'MEETING',
  EMAIL = 'EMAIL',
  CHAT = 'CHAT',
  MANUAL = 'MANUAL',
}

/** Statuses that still need someone to act. */
export const OPEN_SUPPORT_TICKET_STATUSES = [
  SupportTicketStatus.OPEN,
  SupportTicketStatus.IN_PROGRESS,
  SupportTicketStatus.WAITING_ON_CUSTOMER,
];

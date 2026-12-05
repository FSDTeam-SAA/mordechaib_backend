import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  SupportTicket,
  SupportTicketSchema,
} from '../../database/schemas/support-ticket.schema';
import { AuditLogsModule } from '../audit-logs/audit-logs.module';
import { ContactsModule } from '../contacts/contacts.module';
import { UsersModule } from '../users/users.module';
import { SupportTicketsController } from './support-tickets.controller';
import { SupportTicketsRepository } from './support-tickets.repository';
import { SupportTicketsService } from './support-tickets.service';

@Module({
  imports: [
    AuditLogsModule,
    ContactsModule,
    UsersModule,
    MongooseModule.forFeature([
      { name: SupportTicket.name, schema: SupportTicketSchema },
    ]),
  ],
  controllers: [SupportTicketsController],
  providers: [SupportTicketsService, SupportTicketsRepository],
  exports: [SupportTicketsService],
})
export class SupportTicketsModule {}

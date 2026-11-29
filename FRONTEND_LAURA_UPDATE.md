# Frontend Integration: Laura Update (Proactive Chief of Staff, Tickets, Knowledge Base)

This document is the complete frontend handoff for the latest Laura (AI Chief of Staff) update.
Implement every section below. Each section says **what changed**, **which endpoint to call**,
**the exact request and response**, and **how the UI should behave**.

The AI chat itself needs **no** frontend change (see §9). Everything else here needs work.

---

## 0. Conventions (apply to every endpoint below)

| Item | Value |
|---|---|
| Base URL | `{BACKEND_URL}/api/v1` |
| Auth | `Authorization: Bearer <accessToken>` (same as every other organizer route) |
| Organization | Taken from the token; never sent in the body |
| Success envelope | `{ "success": true, "data": <payload> }` - all examples below show only `data` |
| Error envelope | `{ "success": false, "statusCode": 400, "message": "...", "path": "/api/v1/...", "timestamp": "..." }` |
| Dates | ISO 8601 UTC strings (`2026-11-30T08:00:00.000Z`); show them in the user's timezone |
| Exception | The **PDF** endpoint (§4.3) returns a raw file, not the JSON envelope |

Role rules: `OWNER` / `ADMIN` can do everything below. `MEMBER` can use support tickets
(create/update) and read the knowledge base list. Hide buttons the current role cannot use;
the backend returns `403` anyway.

---

## 1. Call / meeting summary format changed (existing screen)

**Where:** every place that shows the AI analysis of a call or meeting, e.g. the call
intelligence detail screen (`GET /call-intelligence/:sourceId/details?sourceType=...` ->
`analysis.summary`) and anything else that renders `analysis.summary`.

**Before:** `summary` was a string (`"- point one\n- point two"`).

**Now:** `summary` is an object:

```json
"summary": {
  "text_summary": "Acme reviewed the proposal and asked for a revised price for 20 seats.",
  "bullet_point": [
    "Acme wants pricing for 20 seats instead of 10.",
    "Decision: legal review starts once the revised quote arrives.",
    "Customer request: send the security questionnaire.",
    "Next step: send the revised quote by Friday."
  ]
}
```

**UI:**
1. Render `text_summary` as a paragraph.
2. Render `bullet_point` underneath as a bulleted list (`<ul>`). It can be an empty array: then show only the paragraph.
3. **Backward compatibility (required):** analyses saved before this update still have a plain string. Handle both:

```ts
type AnalysisSummary = { text_summary: string; bullet_point: string[] } | string | null | undefined;

function normalizeSummary(summary: AnalysisSummary) {
  if (!summary) return null;
  if (typeof summary === "string") {
    const lines = summary.split("\n").map((l) => l.replace(/^\s*[-•*]\s*/, "").trim()).filter(Boolean);
    return lines.length > 1
      ? { text_summary: "", bullet_point: lines }
      : { text_summary: summary.trim(), bullet_point: [] };
  }
  return { text_summary: summary.text_summary ?? "", bullet_point: summary.bullet_point ?? [] };
}
```

Never render the object directly (it would print `[object Object]`).

---

## 2. Two new AI proposal types (existing proposal cards)

Laura now proposes two new kinds of work from calls and meetings, next to `CREATE_TASK` and
`SCHEDULE_MEETING`. They go through the **same** approval flow you already have.

Existing endpoints (unchanged; they now also return the new types):

| Method | Path | Purpose |
|---|---|---|
| GET | `/call-intelligence/proposals?actionType=&status=&sourceId=&sourceType=&page=&limit=` | List proposals |
| GET | `/call-intelligence/proposals/:id` | One proposal |
| PATCH | `/call-intelligence/proposals/:id` | Edit a PENDING proposal: body `{ "payload": { ...changed fields } }` |
| POST | `/call-intelligence/proposals/:id/action` | `{ "action": "APPROVE" }`, `{ "action": "REJECT", "reason": "..." }`, `{ "action": "RETRY" }` |

> The old "action center" (`GET /ai-actions/action-center`) only returns tasks and meetings.
> Use `GET /call-intelligence/proposals` to show the new types.

### 2.1 `UPDATE_CONTACT` - update a customer in Noltra's CRM

Proposed when a call/meeting is with a known customer and something worth recording happened.

```json
{
  "id": "6752c0f1a2b3c4d5e6f70811",
  "actionType": "UPDATE_CONTACT",
  "status": "PENDING",
  "proposedByAgent": { "id": "66cc...a1", "name": "Stitch", "type": "SALES" },
  "source": { "type": "CALL_TRANSCRIPT", "id": "RE1234..." },
  "confidence": 0.9,
  "evidence": [{ "text": "Can you send a proposal for 20 seats?" }],
  "payload": {
    "customerId": "66cc9bdfa847ea856c7b41c1",
    "leadStatus": "PROPOSAL",
    "note": "Acme asked for a proposal for 20 seats by Friday. Budget approved by their CFO."
  }
}
```

- `customerId` (always present): the Noltra contact. Load its name with your existing contact API (`GET /contacts/:id`) and show it.
- `leadStatus` (optional): the new lead status. Values: `NEW`, `CONTACTED`, `QUALIFIED`, `PROPOSAL`, `HOT_LEAD`, `NEGOTIATION`, `CLOSED_WON`, `CLOSED_LOST`.
- `note` (optional, up to 10,000 chars): will be saved as a customer note marked as written by AI.
- At least one of `leadStatus` / `note` is always present.

**Card UI:** title "Update customer: {contact name}". Show "Lead status -> {leadStatus}" (as a
badge, with the current status if you have it) and the note text. Edit form: lead status
dropdown + note textarea (do **not** allow changing `customerId`). Approve / Reject as usual.

**After approval:** `status` becomes `EXECUTED`, `targetResourceType: "CONTACT"`,
`targetResourceId` = the contact id -> "View customer" links to the contact page.

### 2.2 `CREATE_SUPPORT_TICKET` - open a support ticket

Proposed when a customer reported a problem on a call/meeting.

```json
{
  "id": "6752c0f1a2b3c4d5e6f70812",
  "actionType": "CREATE_SUPPORT_TICKET",
  "status": "PENDING",
  "proposedByAgent": { "id": "66cc...a3", "name": "Classy", "type": "SUPPORT" },
  "payload": {
    "subject": "Invoice charged twice",
    "description": "Acme was charged twice for the October invoice and wants a refund.",
    "priority": "HIGH",
    "category": "Billing",
    "customerId": "66cc9bdfa847ea856c7b41c1"
  }
}
```

- `subject` 3-200 chars, `description` up to 10,000, `priority` `LOW` | `MEDIUM` | `HIGH` | `URGENT`, `category` optional (up to 100), `customerId` optional.

**Card UI:** title "Create support ticket: {subject}", priority badge, category, customer
name (if `customerId`), description. Edit form: subject, description, priority, category.

**After approval:** `targetResourceType: "SUPPORT_TICKET"`, `targetResourceId` = ticket id ->
"View ticket" links to the ticket page (§5).

### 2.3 Other small changes
- `CREATE_TASK` and `SCHEDULE_MEETING` payloads from calls may now include `customerId` (already supported by the backend; show the customer name if you display customers on those cards).
- `targetResourceType` can now be `TASK`, `PLATFORM_MEETING`, `CALENDAR_EVENT`, `CRM_RECORD`, **`CONTACT`**, **`SUPPORT_TICKET`**.
- Per-source proposal counts (call intelligence list `actionSummary`) have a new field `supportTickets` (number). `crmUpdates` now also counts `UPDATE_CONTACT`.
- Add the two new types to any `actionType` filter dropdown.

---

## 3. "Needs your attention" panel (new)

Laura now watches the business and ranks what needs the owner's attention. Show this on the
Chief of Staff page (top) and optionally as a dashboard widget.

### 3.1 Endpoint

`GET /chief-of-staff/attention` (OWNER / ADMIN)

Optional query: `ai=false` -> same items, rule-based wording, faster (no AI call). Use the
default (AI wording) for the page, and `?ai=false` for a small dashboard widget that refreshes often.

**Response `data`:**

```json
{
  "generatedAt": "2026-11-30T08:00:00.000Z",
  "summary": "Good morning Mordy. Three things need your attention today: the Acme deal passed its close date, a customer is waiting on an urgent ticket, and one task is overdue.",
  "counts": { "URGENT": 2, "IMPORTANT": 1, "CAN_WAIT": 1 },
  "aiAssessed": true,
  "items": [
    {
      "signalId": "DEAL_PAST_CLOSE:6752...",
      "kind": "DEAL_PAST_CLOSE",
      "urgency": "URGENT",
      "headline": "Acme renewal is past its close date",
      "why": "USD 40,000 in stage \"Contract sent\". Expected to close 2026-11-25.",
      "recommendedAction": "Confirm the real close date with Acme and update the deal.",
      "actionUrl": "/crm",
      "entityType": "CRM_DEAL",
      "entityId": "6752...",
      "stage": "past-close:2026-11-25"
    }
  ]
}
```

`kind` values and what they mean:

| kind | Meaning | entityType |
|---|---|---|
| `TASK_OVERDUE` | Open task past its due date | `TASK` |
| `TASK_DUE_SOON` | Task due within 24 h | `TASK` |
| `FOLLOW_UP_PENDING` | Follow-up promised on a call/meeting, still open after 2 days | `MEETING_FOLLOW_UP` |
| `PROPOSAL_STALE` | Customer stuck in PROPOSAL / NEGOTIATION for 7+ days | `CONTACT` |
| `DEAL_INACTIVE` | CRM deal with no update for 14+ days | `CRM_DEAL` |
| `DEAL_PAST_CLOSE` | Open CRM deal past its close date | `CRM_DEAL` |
| `APPROVAL_WAITING` | AI proposal waiting for approval/answer for 24 h+ | `AI_ACTION_PROPOSAL` |
| `TICKET_OPEN` | Urgent ticket, or high/old ticket still open | `SUPPORT_TICKET` |
| `MEETING_UPCOMING` | Meeting in the next 24 h | `PLATFORM_MEETING` |

### 3.2 UI
1. Show `summary` at the top (Laura's voice).
2. Show `counts` as three chips: Urgent (red), Important (amber), Can wait (grey).
3. List `items` grouped by `urgency` in this order: URGENT, IMPORTANT, CAN_WAIT. Each row: `headline` (bold), `why` (muted), `recommendedAction` (prefixed "Next:"). The row (or a "Open" button) navigates to `actionUrl` (§7).
4. Empty state (`items: []`): show `summary` ("Nothing needs your attention right now...").
5. Loading can take a few seconds with AI wording: show a skeleton. Refresh on page focus or every 5 minutes; do not poll faster.
6. Optional "Ask Laura" button per item: open the chat prefilled with e.g. `"Help me with: {headline}"`.

---

## 4. Daily briefing: email, PDF, "send now" (new)

**How it works (backend, automatic):** every day at 08:00 in each owner's/admin's timezone,
the backend generates the TODAY briefing and sends:
- an **email** ("Good morning {name}: N things need your attention today") with the attention list, the briefing summary and the **PDF attached**,
- an **in-app notification** of type `DAILY_BRIEFING` (§6).

Users can turn this off with the `dailyBriefings` notification setting (§6.2).

### 4.1 Existing briefing screens
The existing briefing endpoints are unchanged (`POST /chief-of-staff/briefings/:type/generate`,
`GET /chief-of-staff/briefings/:type`, `GET /chief-of-staff/briefings/id/:briefingId`).
Fix the existing items the client reported: match the Figma design and show the agent images
(each agent has `imageUrl` in the agents data).

### 4.2 "Send me today's briefing now" button

`POST /chief-of-staff/daily-briefing/send-now` (OWNER / ADMIN, no body, max 3 calls/min)

**Response `data`:**

```json
{ "status": "DELIVERED", "dateKey": "2026-11-30", "briefingId": "6752...", "degraded": false }
```

| status | Meaning | UI message |
|---|---|---|
| `DELIVERED` | Emailed + notification created (also returned if it was already sent today) | "Today's briefing was sent to your email." |
| `REQUESTED` | Briefing is still being generated; it will be emailed within ~10 minutes | "Preparing your briefing. It will arrive in your email shortly." |
| `FAILED` | Could not be delivered today | "We couldn't send today's briefing. Please try again later." |
| `SKIPPED` | User not active | Show the generic error |

`degraded: true` means the AI briefing failed and the email contained only the attention list.
It is sent once per user per day.

### 4.3 Download PDF button

`GET /chief-of-staff/briefings/id/:briefingId/pdf` (OWNER / ADMIN)

- Returns the **file itself** (`Content-Type: application/pdf`, `Content-Disposition: attachment; filename="laura-briefing-today-2026-11-30.pdf"`). **Not** the JSON envelope.
- `404` if the briefing is not READY yet; disable the button until the briefing `status` is `READY`.

```ts
const res = await fetch(`${API}/chief-of-staff/briefings/id/${briefingId}/pdf`, {
  headers: { Authorization: `Bearer ${token}` },
});
if (!res.ok) throw new Error("PDF not available");
const blob = await res.blob();
const url = URL.createObjectURL(blob);
const a = Object.assign(document.createElement("a"), { href: url, download: `laura-briefing-${dateKey}.pdf` });
a.click();
URL.revokeObjectURL(url);
```

Put the button on the briefing screen header ("Export PDF").

---

## 5. Customer support tickets (new page)

Tickets for the organization's **own customers** (not the existing "contact Noltra support"
feature at `/support/requests`, which stays as it is). Laura creates them from calls after
approval (§2.2); users can also create them by hand.

Suggested route: `/customer-support/tickets` (list) and `/customer-support/tickets/:id` (detail).
Add a "Support tickets" item to the sidebar.

### 5.1 Ticket object

```json
{
  "id": "6752c1aa0b1c2d3e4f506172",
  "ticketNumber": "TCK-20261130-A1B2C3",
  "subject": "Invoice charged twice",
  "description": "Acme was charged twice for the October invoice and wants a refund.",
  "category": "Billing",
  "priority": "HIGH",
  "status": "OPEN",
  "channel": "PHONE",
  "customerId": "66cc9bdfa847ea856c7b41c1",
  "assignedToUserId": null,
  "resolutionNote": null,
  "resolvedAt": null,
  "source": { "type": "CALL_TRANSCRIPT", "id": "RE1234..." },
  "aiActionProposalId": "6752c0f1a2b3c4d5e6f70812",
  "proposedByAgent": { "id": "66cc...a3", "name": "Classy", "type": "SUPPORT" },
  "createdByUserId": "66cc...b1",
  "createdAt": "2026-11-30T07:12:00.000Z",
  "updatedAt": "2026-11-30T07:12:00.000Z"
}
```

Enums:
- `priority`: `LOW`, `MEDIUM`, `HIGH`, `URGENT`
- `status`: `OPEN`, `IN_PROGRESS`, `WAITING_ON_CUSTOMER`, `RESOLVED`, `CLOSED`
- `channel`: `PHONE`, `MEETING`, `EMAIL`, `CHAT`, `MANUAL`

Nullable: `category`, `customerId`, `assignedToUserId`, `resolutionNote`, `resolvedAt`,
`source`, `aiActionProposalId`, `proposedByAgent`.

### 5.2 Endpoints

**List** - `GET /customer-support/tickets`

| Query | Type | Default | Notes |
|---|---|---|---|
| `page` | int | 1 | |
| `limit` | int 1-100 | 20 | |
| `status` | enum | - | One status (takes precedence over `openOnly`) |
| `openOnly` | `true`/`false` | - | OPEN + IN_PROGRESS + WAITING_ON_CUSTOMER |
| `priority` | enum | - | |
| `customerId` | Mongo id | - | Tickets of one customer (use on the contact page) |
| `search` | string <= 200 | - | Subject, description, ticket number |

Response `data`:
```json
{ "items": [ /* ticket objects */ ], "pagination": { "page": 1, "limit": 20, "total": 37, "pages": 2 } }
```

**Create** - `POST /customer-support/tickets` (OWNER / ADMIN / MEMBER)
```json
{
  "subject": "Cannot log in to the portal",
  "description": "Customer says the reset email never arrives.",
  "priority": "MEDIUM",
  "category": "Account",
  "channel": "EMAIL",
  "customerId": "66cc9bdfa847ea856c7b41c1",
  "assignedToUserId": "66cc9bdfa847ea856c7b41b9"
}
```
Required: `subject` (3-200), `description` (1-10,000). Everything else optional.
Response `data`: the created ticket object (status `OPEN`).

**Get one** - `GET /customer-support/tickets/:id` -> ticket object (`404` if not found).

**Update** - `PATCH /customer-support/tickets/:id` (OWNER / ADMIN / MEMBER). Send only changed fields:
```json
{ "status": "RESOLVED", "resolutionNote": "Refund issued on 2026-11-30." }
```
Allowed: `subject`, `description`, `category`, `priority`, `customerId`, `assignedToUserId`,
`status`, `resolutionNote` (<= 5,000). Response `data`: the updated ticket.
Setting `RESOLVED`/`CLOSED` sets `resolvedAt`; reopening clears it.
Errors: `400` "No support ticket changes were provided"; `400` if `assignedToUserId` is not in the organization; `404`.

### 5.3 UI
- **List:** table with Ticket # / Subject / Customer / Priority badge / Status badge / Channel / Age ("3 days") / Assignee. Filters: Open only (default on), status, priority, search. "New ticket" button.
- **Detail:** header (number, subject, status dropdown, priority dropdown, assignee picker), description, customer link, resolution note box (shown when status is RESOLVED/CLOSED), and if `proposedByAgent` is set a small line "Created by {agent name} from a {phone call/meeting}".
- **Contact page:** add a "Support tickets" tab using `?customerId=`.
- Priority colours: URGENT red, HIGH orange, MEDIUM blue, LOW grey.

---

## 6. Notifications (existing notification center + settings)

### 6.1 Two new notification types

Existing endpoints (unchanged): `GET /notifications?status=ALL|UNREAD|READ&type=&page=&limit=`,
`GET /notifications/unread-count`, `PATCH /notifications/read-all`, `PATCH /notifications/:id/read`, `PATCH /notifications/:id/unread`.

New `type` values:

**`DAILY_BRIEFING`**
```json
{
  "id": "6752...",
  "type": "DAILY_BRIEFING",
  "title": "Good morning Mordy: 3 things need your attention today",
  "message": "Three things need your attention today: ...",
  "actionUrl": "/chief-of-staff/briefings/6752...",
  "metadata": { "briefingId": "6752...", "dateKey": "2026-11-30" },
  "readAt": null,
  "createdAt": "2026-11-30T02:10:00.000Z"
}
```
`actionUrl` is `/chief-of-staff` when the AI briefing could not be generated that day.

**`ATTENTION_ALERT`** (created hourly when something becomes urgent/important; each item is announced once per escalation)
```json
{
  "id": "6752...",
  "type": "ATTENTION_ALERT",
  "title": "Urgent ticket: Invoice charged twice",
  "message": "TCK-20261130-A1B2C3, urgent priority, opened today, status open. Assign someone and reply to the customer with a timeline.",
  "actionUrl": "/customer-support/tickets/6752...",
  "metadata": {
    "kind": "TICKET_OPEN",
    "urgency": "URGENT",
    "entityId": "6752...",
    "recommendedAction": "Assign someone and reply to the customer with a timeline."
  },
  "readAt": null,
  "createdAt": "2026-11-30T09:05:00.000Z"
}
```

**UI:**
- Icons: `DAILY_BRIEFING` -> sun / briefing icon; `ATTENTION_ALERT` -> alert icon, red for `metadata.urgency === "URGENT"`, amber for `IMPORTANT`.
- Clicking a notification marks it read and navigates to `actionUrl` (§7).
- Add both types to the notification type filter.

### 6.2 Two new notification settings

`GET /settings/notifications` and `PATCH /settings/notifications` now include:

```json
{
  "emailNotifications": true,
  "inAppNotifications": true,
  "agentTaskCompletions": true,
  "meetingReminders": true,
  "weeklyRoiReports": true,
  "productUpdates": true,
  "dailyBriefings": true,
  "attentionAlerts": true
}
```

Add two toggles on the notification settings screen:
- **Daily briefing from Laura** (`dailyBriefings`) - "Every morning: what needs your attention, by email with a PDF."
- **Attention alerts** (`attentionAlerts`) - "Tell me when something becomes urgent (urgent ones also by email)."

`PATCH` body example: `{ "dailyBriefings": false }`.

---

## 7. Links used in notifications, emails and the attention panel

`actionUrl` values are frontend paths. Each must open a real page (add a route or redirect):

| actionUrl | Must open |
|---|---|
| `/tasks/:id` | Task detail |
| `/contacts/:id` | Customer/contact detail |
| `/crm` | CRM / pipeline page |
| `/calendar` | Calendar (follow-ups, meetings) |
| `/call-intelligence/proposals/:id` | The AI proposal (approve/reject) |
| `/customer-support/tickets/:id` | Support ticket detail (§5) |
| `/chief-of-staff/briefings/:id` | Briefing detail |
| `/chief-of-staff` | Chief of Staff page |

If any of these paths differs from your current routes, add a redirect in the frontend router,
or tell the backend team the real path so it can be changed in one place.

Emails link to `{FRONTEND_URL}{actionUrl}`, so these routes must also work on a fresh page load (deep links), redirecting to login and back if needed.

---

## 8. Knowledge base (new page)

Owners upload company documents (price lists, policies, contracts, FAQs). Laura reads them and
answers chat questions from them, naming the document.

Suggested route: `/knowledge-base`. Sidebar item: "Knowledge base".

### 8.1 Document object

```json
{
  "id": "6752d0aa0b1c2d3e4f506199",
  "title": "Price list 2026",
  "originalName": "price-list-2026.pdf",
  "mimeType": "application/pdf",
  "sizeBytes": 482113,
  "status": "READY",
  "chunkCount": 38,
  "truncated": false,
  "failureMessage": null,
  "uploadedByUserId": "66cc...b1",
  "createdAt": "2026-11-30T08:00:00.000Z",
  "updatedAt": "2026-11-30T08:00:41.000Z"
}
```

`status`: `PROCESSING` -> `READY` or `FAILED`. `truncated: true` = very long document, only the
first part was indexed. `failureMessage` is user-readable (e.g. "The PDF is password-protected.").

### 8.2 Endpoints

**Upload** - `POST /knowledge-base/documents` (OWNER / ADMIN), `multipart/form-data`:

| Field | Required | Notes |
|---|---|---|
| `file` | yes | One file: PDF, DOCX, TXT, MD or CSV, max 15 MB |
| `title` | no | Defaults to the file name |

```ts
const form = new FormData();
form.append("file", file);
if (title) form.append("title", title);
await fetch(`${API}/knowledge-base/documents`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}` }, // do NOT set Content-Type; the browser sets the boundary
  body: form,
});
```

Response `data`: the document with `status: "PROCESSING"` (returns immediately; processing runs in the background, usually 5-60 s).
Errors: `400` no file / too large; `409` "This document is already in the knowledge base" (same file uploaded twice) or "The knowledge base is full..."; `429` more than 10 uploads per minute.

**List** - `GET /knowledge-base/documents` -> `data: { "items": [ /* documents, newest first, max 200 */ ] }`

**Get one** - `GET /knowledge-base/documents/:id` -> document object.

**Delete** - `DELETE /knowledge-base/documents/:id` (OWNER / ADMIN) -> `data: { "deleted": true, "id": "..." }`

### 8.3 UI
1. Drag-and-drop upload area ("PDF, Word, text or CSV up to 15 MB") + optional title input. Validate type and size in the browser before uploading.
2. Table: Title / File / Size / Status / Passages (`chunkCount`) / Uploaded / Delete.
3. **Polling:** while any document is `PROCESSING`, re-fetch the list every 3 s; stop when none are processing. Show a spinner + "Reading document..." for PROCESSING, a green "Ready" badge for READY, and a red "Failed" badge with `failureMessage` as tooltip/text for FAILED.
4. FAILED documents: offer "Remove" (then the user can upload again).
5. `truncated: true`: show a small note "Only the first part of this long document was indexed."
6. Delete asks for confirmation ("Laura will no longer use this document.").
7. Empty state: explain what to upload and that Laura will answer questions from these documents in chat.

---

## 9. AI chat - no change required

The existing "Ask Laura" chat endpoints and streaming work exactly as before. Laura can now, inside the same chat:
- answer "what needs my attention?" from the attention monitor,
- list support tickets,
- search the knowledge base and quote documents,
- hand work to specialist agents (Sales "Stitch", Operations "Busy", Support "Classy", Marketing "Sosi", Strategy "Dexter", Design "Happy") and credit them in the reply.

New streamed progress labels you may see (render them like the existing ones):
"Checking what needs your attention", "Reviewing support tickets", "Searching your documents",
"Asking a specialist agent". Proposal types returned by chat are unchanged.

---

## 9A. New read route: synced pipeline deals (optional UI)

`GET /crm/deals` (OWNER / ADMIN) - the HubSpot/Salesforce deals Noltra has synced. Laura and the
Sales agent use it for "which deals are at risk"; the frontend can use it for an "At-risk deals" card.

Query: `stageCategory` (`OPEN`|`WON`|`LOST`), `provider` (`HUBSPOT`|`SALESFORCE`), `notUpdatedForDays` (1-365),
`pastCloseOnly` (`true`), `search`, `page` (default 1), `limit` (1-100, default 25).

Response `data`:
```json
{
  "items": [{
    "id": "6752...", "provider": "HUBSPOT", "externalId": "hs-deal-1", "name": "Acme renewal 2027",
    "amount": 40000, "currency": "USD", "stage": "contractsent", "stageCategory": "OPEN",
    "closeDate": "2026-11-25T00:00:00.000Z", "ownerName": null,
    "lastCrmUpdateAt": "2026-11-09T00:00:00.000Z", "daysSinceCrmUpdate": 20, "pastCloseDate": true
  }],
  "pagination": { "page": 1, "limit": 25, "total": 1, "pages": 1 }
}
```
Example "At-risk deals" card: `?stageCategory=OPEN&notUpdatedForDays=14`, highlight `pastCloseDate: true` in red.

---

## 10. Implementation checklist

- [ ] §1 Summary renderer handles object + legacy string, everywhere `analysis.summary` is shown
- [ ] §2 Proposal cards + edit forms for `UPDATE_CONTACT` and `CREATE_SUPPORT_TICKET`; new `targetResourceType` links; filters
- [ ] §3 "Needs your attention" panel on the Chief of Staff page (+ optional dashboard widget with `?ai=false`)
- [ ] §4 "Send me today's briefing" button; "Export PDF" button (blob download); briefing UI matches Figma; agent images shown
- [ ] §5 Support tickets list, detail, create, update; contact page tab; sidebar item
- [ ] §6 Notification icons/filters for `DAILY_BRIEFING` and `ATTENTION_ALERT`; two new settings toggles
- [ ] §7 Every `actionUrl` path opens a real page, including on a fresh load from an email
- [ ] §8 Knowledge base page: upload, polling, statuses, delete
- [ ] Role-based hiding of owner/admin-only actions

## 11. How to test end to end

1. **Ticket from a call:** make a test call where the customer reports a problem -> a `CREATE_SUPPORT_TICKET` proposal appears -> approve -> ticket shows in the tickets list with channel PHONE and "Created by Classy".
2. **CRM update from a call:** call a customer whose phone number is saved on a contact, ask for a proposal -> `UPDATE_CONTACT` proposal (lead status PROPOSAL + note) -> approve -> the contact shows the new status and an AI note.
3. **Attention panel:** create a task with a due date in the past -> open the Chief of Staff page -> it appears under Important/Urgent with a "Next:" step; clicking opens the task.
4. **Daily briefing:** click "Send me today's briefing now" -> email arrives with the PDF; a `DAILY_BRIEFING` notification appears; "Export PDF" downloads the same briefing.
5. **Alerts:** within the next hour after step 3, an `ATTENTION_ALERT` notification appears for the overdue task (only once).
6. **Knowledge base:** upload a price list PDF -> status goes PROCESSING -> READY -> ask Laura in chat "What does the Pro plan cost?" -> the answer names the document.
7. **Settings:** turn off "Attention alerts" -> no new alert notifications for that user.

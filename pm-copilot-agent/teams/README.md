# Approving meeting to-dos in Teams (Luna)

New to-dos drafted from meetings are posted to one Teams chat as cards with **Approve** / **Reject**.
An approver's click writes to Jira exactly as the web page does; the card then shows who decided.
Deciding on the web page updates the card too. Code: `src/teams.js`.

## One-time setup

1. **The bot** is the existing "Luna Delivery Copilot", registered in the Teams Developer Portal
   (not an Azure resource): App ID / bot ID `b31f5c90-8240-41d9-a1fd-bb9de28d5517`, tenant rda.ai
   (`2cb084b9-f1b5-4878-b639-adf3a4f719c0`). In dev.teams.microsoft.com → Tools → Bots → Luna:
   *Configure* → HTTPS endpoint `https://ai-factory.demo.rda.ai/DeliveryCopilot/api/teams/messages`;
   *Client secrets* → add one for the server. In Apps → Luna → App features → Bot, tick the
   *Group chat* scope if the approval chat is a group chat.
2. **Server `.env`** (then restart `delivery-copilot`):
   ```
   TEAMS_APP_ID=<Microsoft App ID>
   TEAMS_APP_PASSWORD=<client secret>
   TEAMS_TENANT_ID=<directory (tenant) id>
   TEAMS_APP_TYPE=SingleTenant          # or MultiTenant, as registered
   TEAMS_APPROVERS=selena.zhang@rda.ai,sherry.liu@rda.ai
   TEAMS_PROJECTS=dayone                # empty = every project
   ```
   The secret goes only in the server's `.env`, never in chat, git, or a PR.
3. **Teams app package**: `TEAMS_APP_ID=<App ID> ./teams/package.sh` builds `teams/luna-teams.zip`.
   In Teams: *Apps → Manage your apps → Upload an app* (or ask the Teams admin to publish it to the
   org), then add **Luna** to the chat "Delivery Copilot Luna testing".
4. **Register the chat**: an approver sends `@Luna register` in it. From then on, each meeting's
   new to-dos are posted there. `@Luna pending` posts the ones already waiting (up to
   `TEAMS_BACKLOG_LIMIT`, default 10).

## Rules

- Two checks, both required, for approve / reject / register / pending:
  1. the person's Teams email is in `TEAMS_APPROVERS` (server `.env`), and
  2. their Delivery Copilot account (same rda.ai email) holds **approve** under Roles & Access,
     and can see the to-do's project. Changing access on Roles & Access applies in Teams at once.
     Accounts whose access comes from a Product Center role must have signed in to the dashboard
     within the last 30 days (that sign-in is how their roles become known); people mapped by
     name on Roles & Access need no sign-in.
- The chat may include the client, so cards carry only the headline (title, project, owner, due,
  meeting). Detail, meeting quotes and reject reasons stay in the dashboard.
- Rejecting requires a reason (typed on the card, not shown to the chat).
- Every inbound call is verified as a Bot Framework token (signature, issuer, audience = our App ID,
  expiry, serviceUrl, our tenant, Teams channel) before it is read; anything else gets 401.
- Check status at `/api/health` → `teams: { configured, registered }`.

## Reminders from the Luna queue

On DayOne → Luna Queue, approvers get a **Remind** button on each row. It opens a picker of the people in the registered chat (the item's owner is pre-selected when their name matches) and Luna posts one message there that @mentions them: the item, why it is flagged, and a link to Delivery Copilot. Only the headline is sent, never meeting notes, because the chat may include the client. Every reminder is in the audit log (`teams-nudge`). Needs the same setup as approvals; the button is greyed out until Luna is connected and the chat is registered.

// Module registration: importing this registers tools/actions/App Home. The worker wires processors and maintenance.
import type { Job } from 'bullmq';
import { registerAction, registerAppHome } from '../core/actions.js';
import { QUEUE, type QueueName } from '../core/queues.js';
import { handleBotReportModAction, registerReportUserTool } from './bot-reports.js';
import { runFailureReview } from './failures/review.js';
import { registerReportFailureTool } from './failures/tool.js';
import { handleAdminAction, handleMemoryAction, publishHome } from './home.js';
import { handleSlash } from './killswitch.js';
import { runMemoryExtraction } from './memory/extract.js';
import { runMemoryPrune } from './memory/prune.js';
import { registerMemoryTools } from './memory/tools.js';
import { handleModAction, handleReport } from './reports.js';
import { runRetention } from './retention.js';
import { expirePendingSends, handleSendCancel, handleSendConfirm, registerSendTool } from './send/send.js';
import { handleFactAction } from './workspace.js';
import { registerScheduleTools, scheduleMaintenance } from './schedule/register.js';
import { handleScheduleAction } from './schedule/home.js';
import { djMaintenance, processHuddleFm, registerDjTools } from './huddlefm/register.js';
import { registerCodeChannelTools } from './code-channels/tools.js';
import { sweepCodeChannels } from './code-channels/lifecycle.js';
import { processCodeChannelStatus } from './code-channels/status.js';
import { registerVault, vaultMaintenance } from './vault/register.js';
import { connectorMaintenance, processConnectorCall, registerConnectors } from './connectors/register.js';
import { registerHomeListActions } from './home-lists.js';

// Tools (front agent only): remember, forget, propose_workspace_fact, send_message, report_user, report_failure
registerMemoryTools();
registerSendTool();
registerReportUserTool();
registerReportFailureTool();
// Reminders and watches: set_reminder, list_reminders, cancel_reminder, create_watch, list_watches, cancel_watch
registerScheduleTools();
// HuddleFM DJ mode (only when HUDDLEFM_USER_ID is set): huddle_dj_mode, huddle_dj, huddle_dj_settings
registerDjTools();
// Code channels (docs/code-channels.md; gated per turn, off unless CODE_CHANNELS=1): open_code_channel, set_view,
// remove_view, report_to_parent, archive_code_channel, ask_code_channel, message_code_channel, the
// move_to_code_channel button action, the invite confirmation buttons and the /archive and /rename commands.
registerCodeChannelTools();

// Interactions
registerAction('send:confirm', handleSendConfirm);
registerAction('send:cancel', handleSendCancel);
registerAction('report:open', handleReport);
// Bot-report moderation actions: registered before the generic 'mod:' prefix (first matching prefix wins).
registerAction('mod:suspend', (ctx) => handleBotReportModAction(ctx, publishHome));
registerAction('mod:review_bot_report', (ctx) => handleBotReportModAction(ctx, publishHome));
registerAction('mod:dismiss_bot_report', (ctx) => handleBotReportModAction(ctx, publishHome));
registerAction('mod:', (ctx) => handleModAction(ctx, publishHome));
registerAction('fact:', (ctx) => handleFactAction(ctx, publishHome));
registerAction('mem:', handleMemoryAction);
// App Home "View all" dialogs (memories, workspace facts, credentials, reminders…): src/features/home-lists.ts
registerHomeListActions();
registerAction('admin:', handleAdminAction);
registerAction('slash:/smasnug', handleSlash);
registerAction('sched:', (ctx) => handleScheduleAction(ctx, publishHome));
// Vault (docs/vault.md; off without VAULT_SECRET_KEY): list_credentials, save_credential, request_credential,
// fetch_with_credential, approval cards and the App Home credential modal.
registerVault(publishHome);
// MCP connectors (docs/mcp-custom-connectors.md; off without VAULT_SECRET_KEY or an enabled catalog entry): App Home
// connect / settings, the prompt-mode approval executor, background calls. Tools are loaded per front user turn (src/agent/front.ts).
registerConnectors(publishHome);
registerAppHome(publishHome);

export const processors: Partial<Record<QueueName, (job: Job) => Promise<void>>> = {
  [QUEUE.huddlefm]: processHuddleFm,
  [QUEUE.codeChannelStatus]: processCodeChannelStatus,
  [QUEUE.connectorCalls]: processConnectorCall,
};

/** Periodic tasks run via the `maintenance` queue: { [taskName]: { everyMs, run } }. */
export const maintenance: Record<string, { everyMs: number; run: () => Promise<void> }> = {
  'features:memory-extraction': { everyMs: 5 * 60 * 1000, run: runMemoryExtraction },
  'features:memory-prune': { everyMs: 30 * 60 * 1000, run: runMemoryPrune },
  'features:failure-review': { everyMs: 10 * 60 * 1000, run: runFailureReview },
  'features:pending-send-expiry': { everyMs: 60 * 1000, run: expirePendingSends },
  'features:retention': { everyMs: 24 * 60 * 60 * 1000, run: async () => void (await runRetention()) },
  // Code channels: day-6 warning, day-7 closing summary + archive (inert unless enabled).
  'features:code-channel-sweep': { everyMs: 60 * 60 * 1000, run: async () => void (await sweepCodeChannels()) },
  ...scheduleMaintenance,
  ...djMaintenance,
  ...vaultMaintenance,
  ...connectorMaintenance,
};

/** Called on SIGTERM before the worker exits. */
export async function onShutdown(): Promise<void> {}

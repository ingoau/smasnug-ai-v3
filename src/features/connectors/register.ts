/**
 * MCP connectors wiring (docs/mcp-custom-connectors.md): App Home actions (`conn:`), modals (`connm:`), the
 * prompt-mode approval executor, and background calls (the `connector-calls` processor + its sweep). The tools
 * themselves are loaded per turn by src/agent/front.ts (loadConnectorTools). Inert without VAULT_SECRET_KEY or with an
 * empty catalog.
 */
import { registerAction, type ActionContext } from '../../core/actions.js';
import { vaultConfigured } from '../vault/crypto.js';
import { processConnectorCall, sweepBackgroundCalls } from './background.js';
import { CONN_ACTION_PREFIX, CONN_MODAL_PREFIX, handleConnectorAction, handleConnectorModal } from './home.js';
import { registerConnectorExecutor } from './tools.js';

type PublishHome = (userId: string) => Promise<void>;

export function registerConnectors(publishHome: PublishHome): void {
  registerConnectorExecutor();
  registerAction(CONN_MODAL_PREFIX, (ctx: ActionContext) => handleConnectorModal(ctx, publishHome));
  registerAction(CONN_ACTION_PREFIX, (ctx: ActionContext) => handleConnectorAction(ctx, publishHome));
}

export { processConnectorCall };

export const connectorMaintenance: Record<string, { everyMs: number; run: () => Promise<void> }> = vaultConfigured()
  ? { 'connectors:background-sweep': { everyMs: 60 * 1000, run: sweepBackgroundCalls } }
  : {};

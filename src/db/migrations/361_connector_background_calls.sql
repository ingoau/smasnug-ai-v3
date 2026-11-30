-- Background connector calls (docs/mcp-custom-connectors.md, "Background calls"): use_connector({ background: true })
-- passes every check in the turn, then the call itself runs in a `connector-calls` job and its result reaches the
-- front agent as an outcome turn (source 'connector_call', src/features/outcome-turn.ts).
create table connector_background_calls (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null,
  thread_id text not null,
  -- The turn + model tool call that started it: a retried tool call never starts a second one.
  turn_id bigint,
  tool_call_id text,
  slug text not null,
  tool text not null,
  -- The permission mode the call passed in its turn (always_allow | auto).
  mode text not null check (mode in ('always_allow', 'auto')),
  -- { cls, args, generation, url, authType }: encrypted like a secret (vault sealFor), nulled once settled.
  payload_enc bytea,
  status text not null default 'queued' check (status in ('queued', 'running', 'ok', 'error', 'failed', 'interrupted', 'skipped')),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  -- Set with the outcome turn, in one transaction (exactly once).
  settled_at timestamptz
);
create unique index connector_background_calls_tool_call on connector_background_calls (turn_id, tool_call_id) where turn_id is not null and tool_call_id is not null;
create index connector_background_calls_owner on connector_background_calls (owner_id);
create index connector_background_calls_open on connector_background_calls (created_at) where settled_at is null;

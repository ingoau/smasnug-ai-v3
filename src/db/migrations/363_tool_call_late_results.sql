-- Late tool results (src/agent/tool-calls.ts recordLateResult): a front tool call that waits on the owner's approval
-- card (outcome mode) or starts a background connector call returns a placeholder in its turn; the real result reaches
-- a later outcome turn. It is written back into the call's tool_calls row, so get_tool_result returns the result,
-- not "Awaiting approval". The approval row remembers its call (background calls already do: turn_id, tool_call_id).
alter table vault_approvals add column if not exists turn_id bigint;
alter table vault_approvals add column if not exists tool_call_id text;
-- The output is the late result: a turn saving its calls afterwards keeps it. A row the late result created before
-- its turn saved the call has tool '' and stays invisible until the turn fills it in (or the retention rules drop it).
alter table tool_calls add column if not exists late_result boolean not null default false;

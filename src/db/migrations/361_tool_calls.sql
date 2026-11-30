-- Tool-call reference (src/agent/tool-calls.ts): each tool call of a front turn, with its full input and output
-- (clipped), so a later turn can look it up by id (`get_tool_result`; ids are listed in <previous_turn_tools>).
-- Only resolves in the same thread for the same speaker; a private (`!p`) turn's calls only in that author's private turns.
-- Thread data: cascades with the thread / turn, goes after the retention window, and is dropped when a message in its
-- channel is deleted in Slack (it may hold a copy), like traces.
create table if not exists tool_calls (
  id text primary key,                              -- 'tc_…', shown to the model
  thread_id text not null references threads(id) on delete cascade,
  channel_id text not null,
  turn_id bigint not null references turns(id) on delete cascade,
  author_id text not null,                          -- the turn's speaker
  ephemeral boolean not null default false,         -- a private (`!p`) turn
  tool text not null,
  input text not null default '',                   -- JSON, clipped
  output text,                                      -- result or error text, clipped; null when it never finished
  is_error boolean not null default false,
  started_at timestamptz not null,                  -- when its turn started
  created_at timestamptz not null default now()     -- stored when its turn ended
);
create index if not exists tool_calls_thread_idx on tool_calls (thread_id);
create index if not exists tool_calls_turn_idx on tool_calls (turn_id);
create index if not exists tool_calls_author_idx on tool_calls (author_id);
create index if not exists tool_calls_channel_created_idx on tool_calls (channel_id, created_at);

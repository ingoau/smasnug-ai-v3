/**
 * Code-derived activity labels for the status indicator (never model-facing). The front loop reports each tool
 * call as it starts; tools that just respond (reply / react / unreact, and the emoji lookup that precedes a
 * reaction) return null: they don't commit the turn to work, and a streamed reply is its own indicator.
 */
const LABELS: Record<string, string> = {
  web_search: 'Searching the web…',
  slack_search: 'Searching Slack…',
  find_people: 'Looking people up…',
  find_channels: 'Looking for channels…',
  fetch_url: 'Reading the page…',
  read_thread: 'Reading the thread…',
  ask_thread: 'Reading the thread…',
  read_public_thread: 'Reading a Slack thread…',
  read_public_channel: 'Reading a Slack channel…',
  read_channel: 'Reading the channel…',
  read_file: 'Opening the file…',
  ask_file: 'Reading the file…',
  create_file: 'Writing a file…',
  calculate: 'Crunching numbers…',
  save_url: 'Downloading a file…',
  download_emoji: 'Downloading emoji…',
  view_profile_picture: 'Looking at a profile picture…',
  upload_emoji: 'Adding an emoji…',
  spawn_subagent: 'Digging in…',
  message_subagent: 'Updating the task…',
  cancel_subagent: 'Stopping the task…',
  read_subagent_result: 'Checking the results…',
  get_tool_result: 'Checking an earlier result…',
  remember: 'Saving a note…',
  forget: 'Forgetting a note…',
  search_memory: 'Checking my notes…',
  search_past_conversations: 'Looking through our past chats…',
  propose_workspace_fact: 'Noting a workspace fact…',
  send_message: 'Preparing a message…',
  read_canvas: 'Reading the canvas…',
  create_canvas: 'Writing a canvas…',
  edit_canvas: 'Updating the canvas…',
  set_reminder: 'Setting a reminder…',
  list_reminders: 'Checking reminders…',
  cancel_reminder: 'Cancelling a reminder…',
  create_watch: 'Setting up a watch…',
  list_watches: 'Checking watches…',
  cancel_watch: 'Cancelling a watch…',
  huddle_dj_mode: 'Asking for the aux…',
  huddle_dj: 'Working the decks…',
  huddle_dj_settings: 'Changing DJ settings…',
  open_code_channel: 'Opening a code channel…',
  set_view: 'Updating a tab…',
  remove_view: 'Removing a tab…',
  report_to_parent: 'Reporting back…',
  ask_code_channel: 'Checking the code channel…',
  message_code_channel: 'Passing it on…',
};

/** Tools that only respond; they never show or change the indicator. */
const RESPONDING = new Set(['reply', 'react', 'unreact', 'edit_message', 'delete_message', 'search_emojis', 'end_turn']);
/** Bookkeeping (leaving / closing the conversation): not work either, no card flashing after a reply. */
RESPONDING.add('leave_thread');
/** Reading a skill's instructions (src/agent/skills.ts) is preparation, not visible work. */
RESPONDING.add('load_skill');
/** Looking up a connector tool's definition (deferred connector tools) is preparation too. */
RESPONDING.add('find_connector_tools');
/** Tools that must stay invisible in the thread (report_user is never hinted at). */
const SILENT = new Set(['report_user']);

export const DEFAULT_ACTIVITY = 'Working…';

/** The status text for a tool call that just started, or null if it shouldn't show/change the indicator. */
export function activityForTool(toolName: string): string | null {
  if (RESPONDING.has(toolName) || SILENT.has(toolName)) return null;
  return LABELS[toolName] ?? DEFAULT_ACTIVITY;
}

/**
 * Bookkeeping a turn typically does after it has replied (notes, workspace facts, reminders / watches): once the
 * reply is visible these change nothing on screen, so the session doesn't flip back to "Working…" for them.
 */
const QUIET_AFTER_REPLY = new Set(['remember', 'forget', 'propose_workspace_fact', 'set_reminder', 'list_reminders', 'cancel_reminder', 'create_watch', 'list_watches', 'cancel_watch']);

/** True if this tool, started after the turn's reply became visible, should not touch the status indicator. */
export function quietAfterReply(toolName: string): boolean {
  return QUIET_AFTER_REPLY.has(toolName);
}

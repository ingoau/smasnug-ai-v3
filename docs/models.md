# Models

Which models the bot uses, and what it falls back to, is set per deployment in one file: `models.json` in the working
directory, or wherever `MODELS_FILE` points. Copy [`models.example.json`](../models.example.json) to start. It is
git-ignored. Without a file, the example itself applies. Code: `src/inference/`.

In Docker, mount the file's directory and set `MODELS_FILE` to the path inside the container. (Mounting only the file
works too, but an editor that replaces the file on save leaves the container with the old one until a restart.)

```json
{
  "endpoints": {
    "hackclub": { "api": "openrouter", "url": "https://ai.hackclub.com/proxy/v1", "keyEnv": "HACKCLUB_AI_KEY" }
  },
  "models": {
    "haiku-hc": { "endpoint": "hackclub", "id": "anthropic/claude-haiku-5.5" }
  },
  "slots": {
    "front": { "models": ["haiku-hc", "haiku", "luna"], "effort": "low" }
  }
}
```

(Shortened: every slot must be there, and every model and endpoint that is used.)

## Endpoints

| Field | |
|---|---|
| `api` | The request format, see below |
| `url` | Base URL, without `/responses`, `/chat/completions` or `/messages`, and without a query string |
| `keyEnv` | Name of the environment variable that holds the API key. The key itself never goes in the file. Leave it out for a server that needs no key |

| `api` | For |
|---|---|
| `anthropic` | The Anthropic API, and servers that copy it |
| `openai` | Responses API for `https://api.openai.com/v1` (with `store: false`), Chat Completions for other hosts such as Groq, vLLM and Ollama |
| `openrouter` | OpenAI-style plus OpenRouter's extras: OpenRouter and Hack Club AI |

Use `openrouter`, not `openai`, for Claude on OpenRouter or Hack Club AI: the plain format has no way to mark what to cache or
to hand Claude back its own signed thinking between tool calls.

Models on an endpoint whose `keyEnv` isn't set are skipped, with a warning in the log.

The relevance gate calls OpenRouter itself, so `OPENROUTER_KEY` has to be set even if no endpoint here uses it, unless
`GATE_MODEL=luna` (then it asks the `yesno` models).

The privacy policy people agree to (`PRIVACY.md`) names the AI providers the example uses. If you add others, serve your own
version with `PRIVACY_POLICY_PATH`.

## Models

| Field | |
|---|---|
| `endpoint` | An endpoint's name |
| `id` | The model id that endpoint uses |
| `name` | Name for people (reply footer, "what model are you"). Default: worked out from the id |
| `fallbackFooter` | `true`: when this model answered instead of the slot's first one, the reply footer says so. Never shown for the first model itself, or the same model (by name) on another endpoint. Only `front` writes replies. Default `false` |
| `claude` | Send requests the way Claude needs them. Default: whether the id looks like a Claude model |
| `reasoning` | `false`: never send a reasoning effort, for models that reject it. Default `true` |
| `timeoutSec` | How long it may be silent before the next model gets a try, see "Falling back". Default 90 |

## Slots

| Slot | Used for | Needs |
|---|---|---|
| `front` | The front agent: everything the bot says | Tools, image input |
| `child` | Subagents, `ask_thread`, `ask_code_channel` | Tools, image input |
| `sandbox` | Subagents that have used a code sandbox, from their next run | Tools, image input |
| `yesno` | The relevance gate and connector check when Jev isn't used, watches | |
| `files` | File and image descriptions, `ask_file` | Image and PDF input |
| `background` | Thread and code channel summaries, memory, titles, failure review, auto-DJ | Structured output |

`models` is tried in order. `effort` is the reasoning effort (`none`, `minimal`, `low`, `medium`, `high`; left out: the
model's default). Some jobs always use their own: titles, file descriptions and yes/no answers `none`, memory extraction and
auto-DJ `low`. Claude never goes below `low`.

## Falling back

A call moves to the next model when one fails, refuses, or stays silent for too long, as long as nothing has been
streamed yet. After that:

| What went wrong | Skipped | For |
|---|---|---|
| Budget spent (HTTP 402, or an error that says so) | Everything on the endpoint | Until midnight UTC |
| Key refused (401) | Everything on the endpoint | 10 minutes |
| Refused (403), or the endpoint doesn't have the model (logged as an error) | That model | 10 minutes |
| Rate limited (429) | That model | `Retry-After`, else 1 minute |
| Silent for too long | That model | 1 minute |
| Anything else (5xx, network, content filter) | Nothing | |

Skipped models go to the end of the line rather than out of it: if all the others fail, they are tried after all, soonest back
first.

"Silent for too long" depends on the call:

- Agent runs are streamed. A model is given up on when nothing at all arrives for `timeoutSec`. Claude thinks without
  streaming it, and meanwhile the endpoint only sends keep-alives: then it gets up to 4 × `timeoutSec` until its first output.
  Once it has started to answer, there is no limit of this kind.
- Everything else gets 2 × `timeoutSec` for the whole answer. Most of those jobs have a time limit of their own (15 s for a
  yes/no answer, up to 90 s for `ask_file` and summaries); a model then gets at most two thirds of what is left of it, so there
  is time for the next one. Running out of that share doesn't make other jobs skip the model.

An agent run stays on the model that answered it instead of going back up the list at its next step: switching loses the
prompt cache and the model's reasoning so far. New runs start from the top. The `usage` table and the traces' steps record the model that answered.

"Budget spent" is recognised by the wording Hack Club AI, OpenRouter, Anthropic and OpenAI use (`BUDGET_EXHAUSTED_RE` in
`src/inference/failures.ts`). A provider that words it differently is still fallen back from, but tried again every time.

## Changing the file

Edits are picked up within a few seconds, for new runs. The worker won't start with a broken file and logs what is wrong
with it; if the file breaks while the worker runs, it logs an error and keeps the last good version. API keys come from the
environment, so a new key needs a restart.

Not in this file: the relevance gate (`GATE_MODEL`) and web search, which have providers of their own.

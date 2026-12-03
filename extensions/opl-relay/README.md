# opl-relay

A routing layer that delegates capabilities to other models, so the active model can use things it cannot do itself. v1 implements the `vision` route: while a text-only model is active, images are analyzed by a configured vision model and the description comes back as text.

## Commands, tools, and configuration

- Tool: `opl_relay` — registered always, **active only while the active model cannot see images** (`input` modalities do not include `image`). Visibility re-syncs on `session_start` and `model_select`; a multimodal model never sees the tool and no interception runs.
- Config: [`configs/opl-relay.json.sample`](../../configs/opl-relay.json.sample) at `<agent-dir>/configs/opl-relay.json` (per call, through the host's agent dir).

## The three surfaces

- **Explicit tool** — `opl_relay({ route: "vision", image, prompt })`. `image` is a file path (absolute or relative to the session directory), a `data:` URL, or a raw base64 string; MIME comes from the extension or, failing that, a signature sniff (png/jpeg/webp/gif/bmp). The description is returned prefixed with `[opl-relay vision via <provider>/<model> (fresh|cached)]`.
- **Auto-read** — when `read` returns an image and the active model is text-only, the image block (and `read`'s `structuredContent`) is replaced with the description, so the model that opened a screenshot actually gets its content.
- **Auto-attach** — when the user submits a message with attached images on a text-only model, each image is relayed **serially within `autoTimeoutMs`**; described images are dropped from the input and their description appended to the text, so the turn proceeds with what the model can read.

## Architecture and flow

- `index.ts` — registers `opl_relay`, the `tool_result` (auto-read) and `input` (auto-attach) handlers, and the visibility sync on `session_start`/`model_select`; all three surfaces converge on one dispatcher, `relayVisionImage`.
- `config.ts` — per-call config resolution from the host's agent dir.
- `utils.ts` — image source resolution, MIME sniffing, `sha256`, the in-session LRU cache, relay context building, result formatting.

```mermaid
flowchart TD
    subgraph EXT["opl-relay"]
        TOOL["opl_relay - explicit tool"]
        AR["auto-read - tool_result on read"]
        AA["auto-attach - input"]
        DISP["relayVisionImage dispatcher"]
        CACHE["in-session LRU cache - sha256 image bytes + model + prompt"]
        STREAM["streamSimple - out-of-band, reasoning level, composed timeout"]
        TOOL --> DISP
        AR --> DISP
        AA --> DISP
        DISP --> CACHE
        DISP --> STREAM
    end
    HOST["Pi host"] -->|session_start / model_select| GATE{"active model sees images?"}
    GATE -->|multimodal| HIDE["opl_relay hidden, auto handlers stand aside"]
    GATE -->|text-only| SHOW["opl_relay active, auto handlers intercept"]
    STREAM --> VM["configured vision model - Pi resolves credentials"]
    HOST -->|session_shutdown| CLEAR["cache + one-shot notice set cleared"]
```

**Auto-read** — a `read` call that returns an image:

```mermaid
sequenceDiagram
    autonumber
    participant M as active model
    participant P as Pi host
    participant E as opl-relay
    participant C as cache
    participant V as vision model

    M->>P: read(image.png)
    P->>E: tool_result (image block in content)
    alt active model is multimodal
        E-->>P: no-op, stands aside
        P-->>M: image block as-is, model sees it natively
    else active model is text-only
        E->>E: gate: enabled, autoRead, route configured
        E->>C: sha256 bytes + model + readPrompt
        alt miss
            E->>V: streamSimple(system prompt, image, readPrompt)
            V-->>E: description text
            E->>C: store, successes only
        else hit
            C-->>E: cached description
        end
        alt relay succeeded
            E-->>P: image block replaced by text, structuredContent set to text
            P-->>M: description, model reads what read returned
        else relay failed, timed out, or route unconfigured
            E-->>P: returns nothing, at most one notify per session per class
            P-->>M: original image stands, Pi shows its native image-omitted note
        end
    end
```

**Auto-attach** — a user message that carries attached images (initial `@image` prompt, RPC, SDK input):

```mermaid
sequenceDiagram
    autonumber
    participant U as user input
    participant P as Pi host
    participant E as opl-relay
    participant V as vision model
    participant M as active model

    U->>P: message with attached images
    P->>E: input event (text, images)
    alt active model is multimodal or autoAttach off
        E-->>P: no transform
        P-->>M: images reach the model natively
    else active model is text-only
        loop each image, serial, within autoTimeoutMs
            E->>V: streamSimple(image, attachPrompt)
            V-->>E: description
        end
        alt at least one image described
            E-->>P: transform: described images dropped, descriptions appended to text, failed images kept
            P-->>M: text with descriptions, kept images get Pi native omitted notes
        else all failed or budget exhausted
            E-->>P: returns nothing, at most one notify per session
            P-->>M: input stands, Pi shows its native image-omitted notes
        end
    end
```

The explicit tool takes the same path through `relayVisionImage` with the caller's own `prompt`, the route's `timeoutMs` composed with the caller's abort signal, and tool errors (not silent fall-through) on failure.

## Failure semantics

Delegation never throws into the host and never blocks a turn:

- **Explicit tool**: every failure (unconfigured, unknown model, model without image input, no credentials, timeout, empty response) returns a tool error with the reason, so the model can react.
- **Auto paths**: on any failure, timeout, or unconfigured route, the handler returns nothing — Pi's native behavior stands (`(image omitted…)` notes, the model working from the text). At most one warning `notify` per session per failure class.
- Timeouts are composed from the route's budget and the caller's abort signal; the delegation stream is `ctx.modelRegistry.streamSimple` (out-of-band, floor-safe), with `reasoning` set from config and credentials resolved by Pi at request time — `auth.json` is never read.
- **Usage billing**: the delegation is out-of-band, so Pi never sees its tokens or cost. On hosts that expose `pi.appendUsage()` (Pi `1.8.0`+), a `type: "usage"` entry (`kind: "relay"`) is appended per fresh (non-cached) call and `opl-footer` bills it. On the `1.0.0` floor and older hosts the append is skipped (the call is gated on the method's presence).

## Caching

Successes are cached **in-session only** (no disk), keyed by `sha256(image bytes) + model ref + prompt`, capped at `cacheEntries` (LRU). The cache and the failure-notice set are cleared on `session_shutdown` (and re-cleared on `session_start`).

## Modularity

`opl-relay` is designed as a routing layer, not a vision tool. `routes` are first-class config entries and `opl_relay` is the single stable model-facing surface:

- v1 ships `route: "vision"` only. Future routes (for example `decisions` or `research` delegations) extend the `routes` config and the tool's `route` literal — no tool rename, no schema migration for the model.
- Each route is independently enabled, timed out, and (for vision) prompted; adding a route must not change how the existing ones behave.

## Configuration

Copy the sample to `~/.pi/agent/configs/opl-relay.json`, set `routes.vision.provider` and `routes.vision.model`, then `/reload` or restart Pi. **An empty `provider`/`model` means unconfigured**: the explicit tool errors clearly and the auto paths no-op.

| Key | Default | Behavior |
|---|---:|---|
| `enabled` | `true` | Kill switch for the whole extension (tool hidden, no interception). |
| `routes.vision.enabled` | `true` | Enable the vision route. |
| `routes.vision.provider` | `""` | Provider id the vision model is registered under in Pi. Empty = unconfigured. |
| `routes.vision.model` | `""` | Model id. Empty = unconfigured. |
| `routes.vision.timeoutMs` | `120000` | Explicit-tool delegation budget. |
| `routes.vision.autoTimeoutMs` | `30000` | Total budget for all auto-read/auto-attach delegations on one event. |
| `routes.vision.maxImageBytes` | `15728640` | Reject images larger than this (15 MiB). |
| `routes.vision.reasoning` | `"minimal"` | Reasoning level for the out-of-band call (`off`…`max`). |
| `routes.vision.autoRead` | `true` | Intercept `read` image results. |
| `routes.vision.autoAttach` | `true` | Intercept user-attached images. |
| `routes.vision.readPrompt` | built-in | Prompt used for auto-read analysis. |
| `routes.vision.attachPrompt` | built-in | Prompt used for auto-attach analysis. |
| `routes.vision.cacheEntries` | `64` | In-session LRU cache size. |

## Live validation matrix

Validated live on Pi 1.7.0 (managed install), vision route `openai-codex/gpt-6-luna`, session model `local.qwen3.8-27b` (text-only, `input: ["text"]`) plus one multimodal model. Reproduce: configure the route, `/reload`, then run each row with the active model as noted.

| # | Surface | How to drive | Expected |
|---|---|---|---|
| 1 | Auto-read, text-only | `read` an image file while a text-only model is active | `[opl-relay vision via <provider>/<model> (fresh)]` + description; image block (and `structuredContent`) replaced |
| 2 | Cross-surface cache | explicit `opl_relay` call with the exact auto-read `readPrompt` | `(cached)`, sub-second, byte-identical description |
| 3 | Explicit tool, fresh | `opl_relay` with a different `prompt` | `(fresh)` within `timeoutMs`; the prompt is part of the cache key |
| 4 | Auto-attach, text-only | `pi -p @image.png "question"` with a text-only model | model answers from the relayed text (image dropped, description appended) |
| 5 | Visibility, multimodal | switch the active model to one with image input | `opl_relay` disappears from the tool set; no interception |
| 6 | Auto-read, multimodal | `read` an image while a multimodal model is active | raw image block, no `[opl-relay]` header; native passthrough |
| 7 | Visibility, back to text-only | switch back to a text-only model | `opl_relay` returns; auto-read intercepts again |
| 8 | Missing file | `opl_relay` with a nonexistent path | tool error `no such image file: <path>`; no host crash |
| 9 | Oversize | `opl_relay` on a file above `maxImageBytes` | tool error `file is <n> bytes; max is <max> bytes` |

Rows 1–9 all passed in the live validation above. These surfaces are pinned by tests only, because live-testing them would break the session or the config: cache clear on `session_shutdown`, caller abort/timeout, auto-path failure retention with the one-shot notify, and LRU eviction at `cacheEntries` (`tests/opl-relay-behavior.test.mjs`, plus the pi-host loader tests).

## v1 limitations (deliberate, future work)

- No image compression or downscaling before delegation — the cap is a hard byte limit.
- No retry or fallback model: a failed relay is a failed relay (explicit tool) or a fall-through to Pi native behavior (auto paths).
- Cache is in-session memory only; nothing persists across sessions.
- No audit log of delegations.
- No interactive `/relay` command; configuration is file-only.
- One image per `opl_relay` call; auto-attach relays serially, so a batch of large images is bounded by `autoTimeoutMs`.

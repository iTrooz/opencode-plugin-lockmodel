# lockmodel

An OpenCode V2 server plugin for a persistent model policy on one root session and its descendant sessions.

## Install

Clone the repository into OpenCode's global plugin directory:

```sh
git clone https://github.com/iTrooz/opencode-plugin-lockmodel.git ~/.config/opencode/plugins/lockmodel
```

OpenCode reloads plugin configuration. The plugin must also be loaded at the location of every protected session. The TUI requires a selected model even to submit a slash command. Commands execute on the server without an LLM request:

```text
/lockmodel set [provider/model]
/lockmodel get
/lockmodel clear
```

Run `set` and `clear` in the root session; descendants inherit that root's current lock and may use `get`. `set` without an argument locks the session's selected model; if none is recorded, select one or specify it explicitly. `set` accepts only models in the current available model list, stores the policy, then switches the root session to that model. If the switch fails the policy remains in force: select that model manually, or clear the policy. Policy survives plugin reloads/server restarts. Clearing does not switch the selected model back. Only provider/model is locked, not a variant. Model IDs may contain slashes; `#variant` is not accepted.

Results appear as a dismissible prompt (choose OK or dismiss it) in the session, not as model input. A newer result replaces this plugin's previous pending result in that session. Model mismatches also attempt to show an actionable prompt before the request is rejected. Forms occupy the question area until dismissed and are not permanent transcript entries.

## Enforcement and limitations

This is a best-effort runtime guard, **not a security boundary or an absolute guarantee**. The experimental session model-resolution hook rejects mismatches it sees; it does not reroute requests. For primary requests it also checks the session’s explicit model selection, because an earlier resolver may have rewritten the hook event. Auxiliary requests are checked against their own hook model instead. OpenCode may still allow a model selection to change: the next request fails until the locked model is selected again or the root lock is changed or cleared. This also applies to subagents: a child configured or selected for any different model must use the locked model to run. The plugin checks the resolved model again at `model.request`, including primary, title, compaction, and session-generate requests. A missing/corrupt policy store or unavailable session ancestry throws rather than intentionally falling back.

Important limits:

- OpenCode has no documented typed rejection API for session hooks; thrown errors are defects, not a stable policy-denial interface. Behavior can change between releases. The plugin attempts to show an actionable prompt for mismatches, but if form creation fails or the hook is bypassed, it cannot guarantee a client-visible explanation. In the tested OpenCode 2.4.5 transient-generation API, the response itself is a generic HTTP 500; the actionable lock reason is also in the server log. Request selection can fail before the hook runs. Running requests cannot be recalled. Commands for the same root are serialized within one plugin instance; separate plugin instances/processes and request dispatch can still race with policy changes.
- An earlier resolver can hide an agent-selected or fallback model when the session has no explicit model, or hide an auxiliary request’s original model. The hook cannot recover those original selections. A concurrent selection change can also differ from the request snapshot. Other plugins can run later, change request transport/body/frames, unload or override this plugin, or issue direct/stateless generation calls. Those paths are outside this lock. Do not rely on it against malicious plugins, users with configuration access, raw provider calls, or for hard spending limits.
- Enforcement only runs in locations where the plugin is active. Moving sessions or spawning children in a location without it can bypass the policy. Forks are not necessarily descendants and are not automatically locked. Child/session deletion does not remove stored root keys.
- The selection control is not blocked; it can display a different model even though requests using it will fail. An unavailable locked model causes a request failure. Clearing or changing a lock while requests are in progress cannot guarantee an immediate cutover.
- If plugin startup or storage initialization fails, OpenCode may continue without the plugin; this plugin cannot prevent requests before it loads. Verify it is active before relying on it.

## Tests

Install dependencies with `bun install`, then run `bun test index.test.js`. The unit tests use mock plugin contexts. Isolated OpenCode 2.4.5 tests exercised commands and confirmed the web UI and TUI display and dismiss command results. A separate loopback mock-provider test confirmed matching-model requests, same-provider and cross-provider mismatch rejection before provider traffic, and child generation after clear. Production providers, all request types and cross-process races were not tested. This plugin targets the documented V2 API and the experimental hook may change.

References: [V2 server plugin API](https://opencode.ai/docs/build/plugins/server), [plugin loading](https://opencode.ai/docs/build/plugins).

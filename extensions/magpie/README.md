# magpie-gemini-app

The Gemini web app's subscription (**AI Pro**, **AI Ultra**, or **Free**) as a [magpie] provider, spoken to
directly: magpie hands the plugin an OpenAI chat-completions request, the plugin builds Google's native
Robin request from it over HTTP/2, and streams the answer back as OpenAI SSE — tool calls, images and
usage included.

No gateway server, no local proxy, no npm dependency: the provider is the [OpenCode extension](../opencode/README.md)
beside this one, imported from source — its transport, OAuth, model table, allowance card
(`auth.usage`) and magpie host fields (`api`, `variants`, icon) all come from there. What lives here
is what magpie needs beyond that extension: the `gemini-search` searcher, and the paste-redirect
sign-in offered first for magpie in a container.

[magpie]: https://github.com/yetone/magpie

## What you get

| | |
|---|---|
| Provider id | `gemini-app` — **Gemini App (Direct HTTP/2)** |
| API | chat completions (`@ai-sdk/openai-compatible`) |
| Sign-in | Google OAuth, by a redirect URL pasted back (first) or a loopback callback |
| Models | `gemini-neon` (256k), `gemini-carbon` (256k, AI Ultra only), `gemini-hydrogen` (256k), `gemini-flash-lite` (128k), `gemini-auto` (128k) |
| Searcher | **Gemini 4 Hydrogen Web Search** (`gemini-search`) — see [Web search](#web-search) |
| Per account | one sign-in per account, several accounts, failover, allowance card (`auth.usage`), quota-aware routing — magpie's own provider handling |
| Concurrency | `magpie.maxConcurrency: 2` (each request is one native turn) |
| Card name | `magpie.name: Gemini App APIs` — without it magpie names a plugin installed by its path after the folder, so the Plugins page would read `magpie` |

`gemini-auto` is the only model a Free account is offered, and the one a Free account's requests are
routed to whatever was asked for. Plus accounts also lose `gemini-neon` and `gemini-carbon`; Pro and
Ultra accounts see everything.

## Install

magpie installs a plugin from its folder, so give it the folder — the whole checkout has to stay
together, because the plugin imports `src/` and `native-wire/` from it:

```sh
git clone https://github.com/iwinux/gemini-app2api.git
git -C gemini-app2api checkout magpie-plugin

magpie plugin add "$PWD/gemini-app2api/extensions/magpie"
magpie plugin                      # gemini-app (Gemini App (Direct HTTP/2), 5 models)  not signed in
magpie plugin --json               # what magpie read: methods, models, limits
magpie plugin login gemini-app     # choose "Remote / Headless — paste redirect URL"
```

Then pick a model for an agent, as with any provider — `magpie claude gemini-app/gemini-neon`, the
model menu of magpie's own page, or whatever the agent reads.

A plugin added by its path is reloaded when its files change, so `git pull` in the checkout (or an edit
to `plugin.mjs`) reaches a running magpie without a restart.

**In a container** the folder has to be inside the container (`docker cp`, or a bind mount), and the
sign-in must be the paste-redirect one: the loopback method starts a callback server on the container's
own loopback, which the browser authorizing the sign-in cannot reach.

## Allowance

The plugin tells magpie how much of each account's allowance is spent, so the account's card on the
**Usage** page, the menu bar and the gateway's routing all read it (`magpie quota`, `GET
/v1/magpie/quotas`). It is Google's own reading, from two read-only RPCs on the sign-in's token:

| RPC | What comes back |
|---|---|
| `GetUsageInfo` | one window per Google label (e.g. “Gemini Pro”), the percent **used**, and when that window starts again |
| `GetUserStatus` | the plan: Free, AI Plus, AI Pro, AI Ultra, Ultra/Neon |

Nothing is cached by the plugin: magpie asks, and asks again when it refreshes. A token near its
end is renewed for the read and saved to the account. What Google doesn't say is left out — a window
with no percent is shown without a share (never as 0% used), and a plan that can't be read leaves the
windows standing. A read that fails names its code (`error`) instead of showing windows, and a
refused sign-in says `signIn: kept` rather than a quota error.

```
$ magpie quota gemini-app
gemini-app · AI Pro · asiamet@gmail.com  subscription  Current usage 2% ↻4h21m 11:57  Weekly limit 0% ↻2d19h Sun 02:57
```

Not told by these RPCs, so not shown: absolute counts per window (amount/limit/unit), banked resets,
the plan's end date, and any balance.

## Web search

magpie can search the web *with* this provider: `gemini-search` is a model of its own, marked
`searches: true`, so magpie offers it wherever it picks a searcher (**Settings → Search**, "Search first
with", `Searcher` in settings: `gemini-app/gemini-search`, the chain `SearcherThen`, or magpie's own
pick). Agents then reach it through magpie's search — the MCP server, Claude Code's `WebSearch` — and
never as a chat model.

| | |
|---|---|
| On the wire | the request arrives as `gemini-search` and leaves as **`gemini-hydrogen` with `native_search: true`**: Google's own grounding, not a plain answer that happens to cite |
| Why its own key | `id: gemini-hydrogen` would make every chat turn look the same; the key is how a search turn is told apart |
| What is dropped | `tools`, `tool_choice`, `parallel_tool_calls`, `response_format` — native search refuses them, and magpie's own search turns carry none |
| Unchanged | the thinking level the caller asked for (`reasoning_effort`), `stream`, and every other model: a chat turn is forwarded untouched |
| Free accounts | the searcher survives the Free tier's model filter, which narrows the chat models alone |
| Effort | `low`/`medium`/`high` declared, so Settings offers a level beside the searcher; a level above none also raises magpie's reply room (8192 / 14096, 4096 with none) |
| Hiding it | tick it out of an agent's model list in magpie's settings; it stays a searcher either way (`disabled: true` would not — magpie drops the model, and the searcher with it) |

## Options

| Option | Effect |
|---|---|
| `signInMethod` = `"code"` · `"auto"` | offer only the paste-redirect sign-in, or only the loopback one; both by default, paste-redirect first |

`magpie plugin options magpie-gemini-app` shows whatever is set, `magpie plugin options magpie-gemini-app off` clears it. There is nothing else to configure: accepting Google's terms is part of signing in (below).

### `NATIVE_PRECONDITION_REQUIRED` — "Before proceeding, please accept our terms of service"

Google's native Gemini endpoint asks for a consent of its own, one that signing in to the
`gemini.google.com` web app does not give: an account can use the web app and still be turned away
here with

```
412 [NATIVE_PRECONDITION_REQUIRED] ... BardStatusException: Before proceeding, please accept our terms of service.
```

This provider accepts it for you **as the sign-in finishes**, because without it Google answers every
request with that 412 and the provider has nothing to offer. The sign-in window says so before you
finish; closing the window leaves the account as it was. A sign-in made before this plugin accepted
the terms does not count, so sign in again:

```sh
magpie plugin logout gemini-app
magpie plugin login gemini-app      # paste redirect URL
```

To tell an account-wide precondition apart from an explicit-mode restriction without accepting
anything, ask for `gemini-app/gemini-auto`: it is the account's own choice of model, and the error
carries Google's sanitized `grpc-message`.

## Test

```sh
bun test extensions/magpie/test/      # or: node --test extensions/magpie/test/
node --test extensions/magpie/test/   # Node 22+, no dependencies
```

Nineteen offline tests: the config hook and its models, the tier-dependent model list, sign-in
method order, the allowance card, and the OpenAI responses built from a scripted native turn (SSE,
one completion, tool calls, a Free account's routing, a precondition failure, a search turn's
rewrite). Nothing signs in and nothing reaches Google — the transport and the OAuth helpers are
stubbed.

## Known limits

- The 412 `NATIVE_PRECONDITION_REQUIRED` text still says **OpenCode** ("restart OpenCode with
  `GEMINI_OPENCODE_ACCEPT_TERMS=1`"), because it comes from the shared `extensions/opencode/fetch.js`:
  here the terms are accepted by the sign-in itself — sign in again if one came back.
- Not on npm, unlike the other extensions in this repository: install it from the checkout. Publishing
  would need a `scripts/build-magpie-package.mjs` that carries `extensions/magpie` plus the `src/` and
  `native-wire/` files it imports, as the other extension packages do.

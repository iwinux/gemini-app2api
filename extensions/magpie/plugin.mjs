// The Gemini web app as a magpie provider. magpie runs OpenCode's v1 provider
// plugins, so the provider itself is the OpenCode extension next door, imported
// from source — its native HTTP/2 transport, OAuth, model table, allowance card
// (`auth.usage`) and Magpie host fields all come from there, not from here.
//
// What lives here is what magpie needs beyond that extension: the `gemini-search`
// searcher (magpie's search turn, sent to Google as a native search) and the
// paste-redirect sign-in offered first, for magpie running in a container.
import { createGeminiAppOpenCodePlugin } from '../opencode/index.js';
import { OPENCODE_MODELS, PROVIDER_ID } from '../opencode/models.js';
import { runNativeToolTurn } from '../../src/gateway/native-search-diagnostic.mjs';

// SEARCH_MODEL is the model magpie searches with (see the README): a key of
// its own, which the fetch below turns into gemini-hydrogen with Google's own
// search switched on. It is not an id (`id:` would put hydrogen on the wire)
// because that is the one way to tell a search turn from a chat turn.
const SEARCH_MODEL = 'gemini-search';
const SEARCH_AS = 'gemini-hydrogen';
const SEARCH_NAME = 'Gemini 4 Hydrogen Web Search';

// searchModel is that model's entry: hydrogen's window and levels, no caller
// tools and no images, which a native search refuses, and searches: true, which
// is what lets magpie pick this model as its searcher (m.searches).
function searchModel() {
  const hydrogen = OPENCODE_MODELS[SEARCH_AS];
  return {
    name: SEARCH_NAME,
    limit: { ...hydrogen.limit },
    reasoning: hydrogen.reasoning,
    tool_call: false,
    attachment: false,
    modalities: { input: ['text'], output: ['text'] },
    searches: true,
    // the levels magpie offers beside its searcher (Settings › Web search):
    // hydrogen takes 0-2 with native search, and a level picked higher than
    // none also raises the reply room magpie gives the search (8192 at low,
    // 14096 at medium; 4096 with none)
    variants: { low: {}, medium: {}, high: {} },
  };
}

// searchTurn is the loader's fetch, with magpie's search model turned into a
// native search: gemini-hydrogen, and native_search true. Native search takes
// no caller tools, no JSON format and no parallel tool calls, so those go;
// anything else, and every other model, is left alone.
export async function searchTurn(fetch, input, init = {}) {
  const body = await requestBody(input, init);
  if (body === null) return fetch(input, init);
  let asked;
  try {
    asked = JSON.parse(body);
  } catch {
    return fetch(input, init); // not JSON: the transport says why, as before
  }
  if (asked?.model !== SEARCH_MODEL) return fetch(input, init);
  const search = { ...asked, model: SEARCH_AS, native_search: true };
  for (const key of ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format']) delete search[key];
  const next = JSON.stringify(search);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set('content-type', 'application/json');
  if (typeof input === 'string' || input instanceof URL) return fetch(input, { ...init, headers, body: next });
  const again = new Request(input, { ...init, headers, body: next });
  return fetch(again, init);
}

// requestBody is the request's body as text: init body first, then the
// Request's own copy (the original is left unread).
async function requestBody(input, init) {
  const raw = init?.body;
  if (typeof raw === 'string') return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(raw));
  if (raw == null && typeof Request !== 'undefined' && input instanceof Request) return await input.clone().text();
  return null;
}

// orderMethods puts the paste-redirect sign-in first: the automatic one starts
// a loopback callback server, which a browser cannot reach when magpie runs in
// a container or on another machine. signInMethod picks one, for a user who
// wants only one offered.
function orderMethods(methods, signInMethod) {
  const list = Array.isArray(methods) ? methods : [];
  const code = list.filter((method) => /paste/i.test(method.label));
  const auto = list.filter((method) => !/paste/i.test(method.label));
  if (signInMethod === 'code') return code;
  if (signInMethod === 'auto') return auto;
  return [...code, ...auto];
}

export function createMagpiePlugin(deps = {}) {
  const { signInMethod, nativeToolRunner = runNativeToolTurn, ...authDeps } = deps;
  // accepting Google's terms is part of signing in, not a switch: with it off
  // the provider answers 412 NATIVE_PRECONDITION_REQUIRED to every request.
  // the native tool runner is what lets a search turn (`native_search`) run
  // at all: the OpenCode extension leaves it to the host to supply
  const opencode = createGeminiAppOpenCodePlugin({
    acceptTerms: true,
    nativeToolRunner,
    allowModelDowngrade: true,
    ...authDeps,
  });

  return async function geminiAppPlugin(input = {}, options = {}) {
    const hooks = await opencode(input, options);
    return {
      async config(cfg) {
        await hooks.config(cfg);
        // the searcher magpie may pick, beside the chat models
        cfg.provider[PROVIDER_ID].models[SEARCH_MODEL] = searchModel();
      },
      auth: {
        ...hooks.auth,
        // the search model is magpie's searcher, which reaches the fetch as
        // gemini-search: turned into a native search here
        loader: async (getAuth) => {
          const loaded = await hooks.auth.loader(getAuth);
          if (typeof loaded?.fetch !== 'function') return loaded;
          return { ...loaded, fetch: (input, init) => searchTurn(loaded.fetch, input, init) };
        },
        methods: orderMethods(hooks.auth.methods, options.signInMethod ?? signInMethod),
      },
      provider: {
        id: PROVIDER_ID,
        // the account's tier narrows the chat models only: a free account keeps
        // its searcher
        async models(provider) {
          const kept = await hooks.provider.models(provider);
          if (provider?.models?.[SEARCH_MODEL]) kept[SEARCH_MODEL] = provider.models[SEARCH_MODEL];
          return kept;
        },
      },
    };
  };
}

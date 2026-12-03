// The Gemini web app as a magpie provider. magpie runs OpenCode's v1 provider
// plugins, so everything below the plugin shape is the OpenCode extension next
// door, imported from source: same native HTTP/2 transport, same OAuth, same
// model table — no npm package, no gateway server, no local proxy.
//
// magpie's own parts are here: which sign-in method is offered first, the
// provider's `api` field, a model list that follows the account's tier, and
// the allowance card (auth.usage).
import { createOpenCodeAuthHook } from '../opencode/auth.js';
import {
  OPENCODE_MODELS,
  PROVIDER_ID,
  PROVIDER_NAME,
  VIRTUAL_BASE_URL,
  mergeOpenCodeConfig,
  filterOpenCodeModels,
} from '../opencode/models.js';
import { resolveOAuthConfig } from '../pi/auth.js';
import { refreshNativeCredential } from '../../native-wire/oauth-loopback.mjs';
import { DEFAULT_OAUTH_PROFILE } from '../../src/gateway/oauth-client-defaults.mjs';
import { fetchGoogleUsageInfo } from '../../src/gateway/quota-transport.mjs';
import { decodeUsageInfo } from '../../src/gateway/quota.mjs';
import { fetchGoogleSubscription } from '../../src/gateway/subscription-transport.mjs';
import { decodeSubscription } from '../../src/gateway/subscription.mjs';

// TERMS says what finishing a sign-in does. Google's native Gemini endpoint
// asks for a consent of its own, one that the gemini.google.com web app never
// gives, and it wants it before it answers anything — so accepting it is part
// of signing in here, not a switch: with it off the provider answers 412
// NATIVE_PRECONDITION_REQUIRED to every request. It is said in the sign-in
// window, where the user still has a browser page to close.
const TERMS =
  'Finishing this sign-in also accepts Google’s terms of service for its Gemini app ' +
  '(the web app’s own consent does not cover the native endpoint this provider uses).';

// PLANS names an account's subscription as its card says it, as pi's
// extension does (extensions/pi/provider.js): the five words, kept here so a
// usage read doesn't load that extension's stream handler.
const PLANS = Object.freeze({
  free: 'Free',
  plus: 'AI Plus',
  pro: 'AI Pro',
  ultra: 'AI Ultra',
  ultra_neon: 'Ultra/Neon',
});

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
// native search: gemini-hydrogen, thinking level 2, and native_search true.
// Native search takes no caller tools, no JSON format and no parallel tool
// calls, so those go; anything else, and every other model, is left alone.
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

// USAGE_TIMEOUT_MS bounds one reading: two small RPCs, on a page that is
// waiting for the answer.
const USAGE_TIMEOUT_MS = 10_000;

// orderMethods puts the paste-redirect sign-in first: the automatic one starts
// a loopback callback server, which a browser cannot reach when magpie runs in
// a container or on another machine. signInMethod picks one, for a user who
// wants only one offered.
function orderMethods(methods, signInMethod) {
  const code = methods.filter((method) => method.label.includes('paste'));
  const auto = methods.filter((method) => !method.label.includes('paste'));
  if (signInMethod === 'code') return code;
  if (signInMethod === 'auto') return auto;
  return [...code, ...auto];
}

// expiresAt is when to renew a token: a minute before Google's own end, as the
// OpenCode extension keeps it.
function expiresAt(expiresInSeconds) {
  const ttl = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 3600;
  return Date.now() + Math.max(60, ttl - 300) * 1000;
}

// signInExpired reports whether a failed read means the sign-in itself is
// stale, which magpie marks on the account rather than showing as a quota
// error.
function signInExpired(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return error?.status === 401 || error?.status === 403 || /AUTH|CREDENTIAL|LOGIN_REQUIRED|REFRESH/i.test(code);
}

export function createMagpiePlugin(deps = {}) {
  const {
    readUsage = fetchGoogleUsageInfo,
    readSubscription = fetchGoogleSubscription,
    refreshCredential = refreshNativeCredential,
    oauthConfig = resolveOAuthConfig,
    usageTimeoutMs = USAGE_TIMEOUT_MS,
    ...authDeps
  } = deps;

  return async function geminiAppPlugin(input = {}, options = {}) {
    const { auth, getSubscriptionTier } = createOpenCodeAuthHook({
      client: input?.client,
      acceptTerms: true,
      ...authDeps,
    });

    // accessToken is the account's access token, renewed when it is near its
    // end and saved back to the account: magpie runs a usage read in the
    // account's scope, so what a plugin writes there lands on that account.
    const accessToken = async (getAuth) => {
      const current = await getAuth();
      if (!current || current.type !== 'oauth' || typeof current.refresh !== 'string' || !current.refresh) {
        throw Object.assign(new Error('Google Gemini OAuth session is signed out: sign in again'), {
          code: 'OAUTH_LOGGED_OUT',
          status: 401,
        });
      }
      const expires = Number.isFinite(current.expires) ? current.expires : 0;
      if (typeof current.access === 'string' && current.access && expires > Date.now() + 60_000) return current.access;

      const renewed = await refreshCredential(oauthConfig({ defaultProfile: DEFAULT_OAUTH_PROFILE }), current.refresh);
      if (!renewed?.accessToken) {
        throw Object.assign(new Error('Google did not renew this sign-in: sign in again'), {
          code: 'OAUTH_REFRESH_FAILED',
          status: 401,
        });
      }
      try {
        await input?.client?.auth?.set?.({
          path: { id: PROVIDER_ID },
          body: {
            type: 'oauth',
            refresh: renewed.refreshToken || current.refresh,
            access: renewed.accessToken,
            expires: expiresAt(renewed.expiresInSeconds),
            ...(current.accountId ? { accountId: current.accountId } : {}),
          },
        });
      } catch {
        // not fatal: the reading still has its token, and the next one renews again
      }
      return renewed.accessToken;
    };

    return {
      async config(cfg) {
        mergeOpenCodeConfig(cfg);
        // magpie's own name for where a provider's requests go (OpenCode reads
        // options.baseURL); the fetch below answers at either.
        const provider = cfg.provider[PROVIDER_ID];
        provider.name = PROVIDER_NAME;
        provider.api ||= VIRTUAL_BASE_URL;
        // the searcher magpie may pick, beside the chat models
        provider.models[SEARCH_MODEL] = searchModel();
      },
      auth: {
        ...auth,
        // the search model is magpie's searcher, which reaches the fetch as
        // gemini-search: turned into a native search here
        loader: async (getAuth) => {
          const loaded = await auth.loader(getAuth);
          if (typeof loaded?.fetch !== 'function') return loaded;
          return { ...loaded, fetch: (input, init) => searchTurn(loaded.fetch, input, init) };
        },
        methods: orderMethods(auth.methods, options.signInMethod).map((method) => ({
          ...method,
          instructions: `${method.instructions} ${TERMS}`,
        })),
        // usage is magpie's own hook: how much of the account's allowance is
        // spent, for the usage page, the menu bar and the gateway's routing.
        // Google tells it in GetUsageInfo (a percent used per window, and when
        // that window starts again) and GetUserStatus (the plan).
        async usage(getAuth, provider, hookOptions = {}) {
          const deadline = AbortSignal.timeout(usageTimeoutMs);
          const signal = hookOptions?.signal ? AbortSignal.any([hookOptions.signal, deadline]) : deadline;
          try {
            const token = await accessToken(getAuth);
            // the allowance matters more than the plan: a plan that can't be
            // read leaves the windows as they are
            const [usage, subscription] = await Promise.allSettled([
              readUsage(token, { signal, timeoutMs: usageTimeoutMs }),
              readSubscription(token, { signal, timeoutMs: usageTimeoutMs }),
            ]);
            if (usage.status === 'rejected') throw usage.reason;

            const account = await getAuth();
            const result = {
              user: account?.accountId || provider?.user || '',
              windows: decodeUsageInfo(usage.value.payload).usageRows.map((row) => ({
                name: row.label || 'Gemini',
                // used, as the row says it: left out when Google names no
                // percent, never 0 for "not said"
                ...(row.providerPercent === null ? {} : { used: row.providerPercent }),
                ...(row.providerTimestamp ? { resetsAt: row.providerTimestamp } : {}),
              })),
            };
            if (subscription.status === 'fulfilled') {
              const tier = decodeSubscription(subscription.value.payload).tier;
              if (tier && tier !== 'unknown') result.plan = PLANS[tier] || tier;
            }
            return result;
          } catch (error) {
            return {
              error: error?.message || 'Google did not say how much of this account is left',
              ...(signInExpired(error) ? { signIn: 'expired' } : {}),
            };
          }
        },
      },
      provider: {
        id: PROVIDER_ID,
        // A free account has gemini-auto alone; plus and pro hide Carbon
        // (Google AI Ultra only). A tier not yet known sees every model.
        async models(provider) {
          const kept = filterOpenCodeModels(provider?.models, getSubscriptionTier());
          // a free account keeps its searcher: the tier narrows chat models only
          if (provider?.models?.[SEARCH_MODEL]) kept[SEARCH_MODEL] = provider.models[SEARCH_MODEL];
          return kept;
        },
      },
    };
  };
}

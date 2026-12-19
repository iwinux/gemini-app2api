// Offline tests: no sign-in, no network. The transport (openTurn) and the
// OAuth/tier helpers are stubbed, so what runs is the plugin's own path — the
// config hook magpie reads, the model table, and the OpenAI response the
// gateway builds out of a scripted native turn.
//
//   node --test extensions/magpie/test/     (bun test runs the same file)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMagpiePlugin } from '../plugin.mjs';
import { INPUT_MODALITIES, OPENCODE_MODELS, PROVIDER_ID, VIRTUAL_BASE_URL } from '../../opencode/models.js';
import { MODEL_SPECS } from '../../../src/openai-contract.mjs';
import { lengthDelimited as m, varintField as v } from '../../../native-wire/protobuf.mjs';

const ALL = Object.keys(MODEL_SPECS);

// makeFrame is one native response frame (text + model attribution), the shape
// src/gateway/native-transport.mjs yields.
function makeFrame(text, { mode = 3, thinking = 2, attribution = 'Used 4 Neon High model' } = {}) {
  return m(
    1003,
    m(
      1,
      Buffer.concat([
        m(1, Buffer.concat([m(1, Buffer.from('resp-1')), m(2, m(1, Buffer.from(text)))])),
        v(9, 1),
        m(30, Buffer.from(attribution)),
        v(41, mode),
        v(42, thinking),
      ]),
    ),
  );
}

function turn(frames, { httpStatus = 200, grpcStatus = 0 } = {}) {
  return {
    cancel() {},
    getSafeStatus: () => ({ httpStatus, grpcStatus, ended: true }),
    events: (async function* () {
      for (const bytes of frames) yield { type: 'frame', bytes };
      yield { type: 'end', httpStatus, grpcStatus };
    })(),
  };
}

// plugin builds the plugin under test; every dep it is not given stays the real
// one, so each test names what it stubs. Without a stub, a tier probe or a
// token refresh would reach Google.
function plugin(deps = {}) {
  return createMagpiePlugin({
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'dev@example.invalid' }),
    ...deps,
  });
}

const signedIn = async () => ({
  type: 'oauth',
  refresh: 'refresh-1',
  access: 'access-1',
  expires: Date.now() + 600_000,
});

async function fetchOf(deps = {}) {
  const hooks = await plugin(deps)({});
  const { fetch } = await hooks.auth.loader(signedIn);
  return fetch;
}

const post = (body) => [
  `${VIRTUAL_BASE_URL}/chat/completions`,
  { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
];

test('the config hook declares gemini-app and its models', async () => {
  const hooks = await plugin()({});
  const cfg = {};
  await hooks.config(cfg);

  const provider = cfg.provider[PROVIDER_ID];
  assert.equal(provider.name, 'Gemini App (Direct HTTP/2)');
  assert.equal(provider.npm, '@ai-sdk/openai-compatible');
  assert.equal(provider.api, VIRTUAL_BASE_URL);
  // the chat models, then magpie's searcher
  assert.deepEqual(Object.keys(provider.models), [...ALL, 'gemini-search']);
  for (const [id, spec] of Object.entries(MODEL_SPECS)) {
    assert.deepEqual(provider.models[id].limit, { context: spec.contextWindow, output: spec.maxTokens });
    assert.equal(provider.models[id].tool_call, true);
    assert.deepEqual(provider.models[id].modalities.input, INPUT_MODALITIES);
  }

  // what the user already configured is kept, magpie's api added
  const kept = { provider: { [PROVIDER_ID]: { models: { 'gemini-neon': { name: 'Mine' } } } } };
  await hooks.config(kept);
  assert.equal(kept.provider[PROVIDER_ID].models['gemini-neon'].name, 'Mine');
  assert.equal(kept.provider[PROVIDER_ID].api, VIRTUAL_BASE_URL);
});

test("the model list follows the account's tier, once a request has read it", async () => {
  const list = async (tier) => {
    const hooks = await plugin({
      decodeSubscription: () => ({ tier }),
      openTurn: () => turn([makeFrame('ok')]),
    })({});
    const { fetch } = await hooks.auth.loader(signedIn);
    const res = await fetch(...post({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(res.status, 200);
    await res.json();
    return Object.keys(await hooks.provider.models({ models: OPENCODE_MODELS }));
  };
  assert.deepEqual(await list('free'), ['gemini-auto']);
  // Free and Plus lose Neon and Carbon; Pro and Ultra see everything
  assert.deepEqual(await list('plus'), ALL.filter((id) => id !== 'gemini-neon' && id !== 'gemini-carbon'));
  assert.deepEqual(await list('pro'), ALL);
  assert.deepEqual(await list('ultra'), ALL);
});

test('two sign-in methods, the paste-redirect one first', async () => {
  const hooks = await plugin()({});
  assert.equal(hooks.auth.provider, 'gemini-app');
  assert.equal(hooks.auth.methods.length, 2);
  assert.match(hooks.auth.methods[0].label, /paste/i);
  assert.match(hooks.auth.methods[1].label, /browser/i);
  for (const method of hooks.auth.methods) assert.equal(method.type, 'oauth');
});

test('signInMethod offers one method', async () => {
  const auto = await plugin()({}, { signInMethod: 'auto' });
  assert.deepEqual(auto.auth.methods.map((method) => method.label), [
    'Google Gemini OAuth (Browser — accepts native Gemini Terms)',
  ]);
  const code = await plugin()({}, { signInMethod: 'code' });
  assert.deepEqual(code.auth.methods.map((method) => method.label), [
    'Google Gemini OAuth (Remote / Paste URL — accepts native Gemini Terms)',
  ]);
});

test('a signed-out account loads no fetch', async () => {
  const hooks = await plugin()({});
  assert.deepEqual(await hooks.auth.loader(async () => ({ type: 'api', key: 'x' })), {});
  assert.deepEqual(await hooks.auth.loader(async () => null), {});
});

test('streams a native turn back as OpenAI SSE', async () => {
  const seen = [];
  const fetch = await fetchOf({
    openTurn: (_token, options) => {
      seen.push(options);
      return turn([makeFrame('Hello from the web app')]);
    },
  });

  const res = await fetch(...post({
    model: 'gemini-neon',
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'Say hello' }],
  }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);

  const sse = await res.text();
  assert.match(sse, /Hello from the web app/);
  assert.match(sse, /"finish_reason":"stop"/);
  assert.match(sse, /"usage":\{"prompt_tokens"/);
  assert.match(sse, /data: \[DONE\]/);
  assert.equal(seen.length, 1);
  assert.match(seen[0].messages[0].content, /Say hello/);
  assert.equal(seen[0].modeCategory, 3);
});

test('answers a non-streaming request with one completion', async () => {
  const fetch = await fetchOf({
    openTurn: () => turn([makeFrame('plain answer', { mode: 1, attribution: 'Used 4 Hydrogen High model' })]),
  });
  const res = await fetch(...post({
    model: 'gemini-hydrogen',
    stream: false,
    messages: [{ role: 'user', content: 'hi' }],
  }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, 'gemini-hydrogen');
  assert.equal(body.choices[0].message.content, 'plain answer');
  assert.equal(body.choices[0].finish_reason, 'stop');
});

test('turns a tool block into OpenAI tool_calls', async () => {
  const fetch = await fetchOf({
    openTurn: () => turn([makeFrame('Checking.\n```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```')]),
  });
  const res = await fetch(...post({
    model: 'gemini-neon',
    stream: false,
    messages: [{ role: 'user', content: 'read README.md' }],
    tools: [{
      type: 'function',
      function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    }],
  }));
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  assert.equal(body.choices[0].message.tool_calls[0].function.name, 'read_file');
  assert.deepEqual(JSON.parse(body.choices[0].message.tool_calls[0].function.arguments), { path: 'README.md' });
});

test('a free account is routed to gemini-auto, with no thinking level', async () => {
  const seen = [];
  const fetch = await fetchOf({
    decodeSubscription: () => ({ tier: 'free' }),
    openTurn: (_token, options) => {
      seen.push(options);
      return turn([makeFrame('free ok', { mode: 4, thinking: 0 })]);
    },
  });
  const res = await fetch(...post({
    model: 'gemini-app/gemini-carbon',
    stream: false,
    thinking_level: 3,
    messages: [{ role: 'user', content: 'hi' }],
  }));
  const body = await res.json();
  assert.equal(body.model, 'gemini-auto');
  assert.equal(seen[0].modeCategory, null);
  assert.equal(seen[0].thinkingLevel, null);
});

test("a precondition failure is a 412 with Google's reason, tried once", async () => {
  for (const stream of [false, true]) {
    let calls = 0;
    const fetch = await fetchOf({
      openTurn: () => {
        calls++;
        return turn([], { httpStatus: 200, grpcStatus: 9 });
      },
    });
    const res = await fetch(...post({
      model: 'gemini-hydrogen',
      stream,
      messages: [{ role: 'user', content: 'Reply only with OK.' }],
    }));
    assert.equal(res.status, 412);
    assert.equal(res.headers.get('x-should-retry'), 'false');
    const body = await res.json();
    assert.equal(body.error.code, 'NATIVE_PRECONDITION_REQUIRED');
    assert.match(body.error.message, /gemini-app\/gemini-auto/);
    assert.equal(calls, 1);
  }
});

test('every sign-in method says that finishing it accepts Google’s terms', async () => {
  const session = {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x',
    done: new Promise(() => {}),
    completeCallbackUrl() {},
    close() {},
  };
  const hooks = await createMagpiePlugin({ startLoopbackLogin: async () => session })({});
  assert.equal(hooks.auth.options, undefined, 'no switch: with the terms unaccepted the provider answers 412 to everything');
  for (const method of hooks.auth.methods) {
    const flow = await method.authorize();
    assert.match(flow.instructions, /Terms of Service/);
  }
});

test('the terms are accepted as the sign-in finishes', async () => {
  // the paste-redirect sign-in, driven as magpie drives it: authorize, then the
  // redirect URL handed back
  const terms = [];
  const done = [];
  const session = {
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=s1',
    done: new Promise((resolve) => done.push(resolve)),
    completeCallbackUrl() {},
    close() {},
  };
  const hooks = await createMagpiePlugin({
    startLoopbackLogin: async () => session,
    refreshNativeCredential: async () => ({ accessToken: 'scoped-access', expiresInSeconds: 3600 }),
    acceptGoogleMainTerms: async (token) => terms.push(token),
    fetchGoogleUsageInfo: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
    identifyGoogleAccount: async () => ({ email: 'dev@example.invalid' }),
  })({});

  const paste = hooks.auth.methods.find((method) => /paste/i.test(method.label));
  const flow = await paste.authorize();
  assert.equal(flow.method, 'code');
  const result = flow.callback('http://127.0.0.1:1/callback?code=abc&state=s1');
  for (const resolve of done) {
    resolve({ refreshToken: 'refresh-1', accessToken: 'access-1', expiresInSeconds: 3600 });
  }
  assert.equal((await result).type, 'success');
  assert.deepEqual(terms, ['scoped-access']);
});

// ---- the allowance card (auth.usage) ------------------------------------------

// usagePayload is a GetUsageInfo answer: one group, one row per window, each a
// label, a percent used and when it starts again (src/gateway/quota.mjs reads
// this shape).
function usagePayload(rows, { groupType = 1 } = {}) {
  return m(3, Buffer.concat([v(1, groupType), ...rows.map(rowField)]));
}
function rowField({ label, used, resetsAt }) {
  return m(2, Buffer.concat([
    ...(resetsAt ? [m(1, v(1, resetsAt))] : []),
    // a percent is a 32-bit float: wire 5, not length-delimited
    ...(used === null || used === undefined ? [] : [floatField(2, used / 100)]),
    m(3, Buffer.from(label)),
  ]));
}
function floatField(number, value) {
  const b = Buffer.alloc(4);
  b.writeFloatLE(value, 0);
  return Buffer.concat([Buffer.from([(number << 3) | 5]), b]);
}

test('the allowance card reads Google’s windows, plan and account', async () => {
  const calls = [];
  const hooks = await createMagpiePlugin({
    fetchGoogleQuota: async (token, options) => {
      calls.push({ token, options });
      return {
        payload: usagePayload([
          { label: 'Weekly limit', used: 42, resetsAt: 1_800_000_000 },
          { label: 'Current usage', used: 12.5, resetsAt: 1_799_000_000 },
          { label: 'Gemini Flash', used: null },
        ]),
      };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'ultra' }),
  })({});
  const usage = await hooks.auth.usage(async () => ({
    type: 'oauth',
    refresh: 'refresh-1',
    access: 'access-1',
    expires: Date.now() + 600_000,
    accountId: 'dev@example.invalid',
  }));

  assert.equal(usage.plan, 'AI Ultra');
  assert.equal(usage.user, 'dev@example.invalid');
  assert.equal(usage.error, undefined);
  assert.equal(usage.signIn, 'kept');
  // Google's own order first (the window in use, then the week), the rest after
  assert.deepEqual(usage.windows[0], {
    name: 'Current usage',
    used: 12.5,
    resetsAt: new Date(1_799_000_000 * 1000).toISOString(),
  });
  assert.equal(usage.windows[1].name, 'Weekly limit');
  assert.equal(usage.windows[1].used, 42);
  // no percent said: no `used`, never 0
  assert.deepEqual(usage.windows[2], { name: 'Gemini Flash' });
  // a live token is used as it is, and the read is bounded
  assert.equal(calls.length, 1);
  assert.equal(calls[0].token, 'access-1');
  assert.equal(typeof calls[0].options.timeoutMs, 'number');
});

test('a stale token is renewed, saved to the account, and used for the read', async () => {
  const saved = [];
  let readWith = null;
  const hooks = await createMagpiePlugin({
    refreshNativeCredential: async (_config, refresh) => ({ accessToken: `renewed-${refresh}`, expiresInSeconds: 3600 }),
    fetchGoogleQuota: async (token) => {
      readWith = token;
      return { payload: usagePayload([{ label: 'Current usage', used: 1 }]) };
    },
    fetchGoogleSubscription: async () => ({ payload: Buffer.alloc(0) }),
    decodeSubscription: () => ({ tier: 'pro' }),
  })({ client: { auth: { set: async (body) => saved.push(body) } } });

  const usage = await hooks.auth.usage(async () => ({
    type: 'oauth',
    refresh: 'rr',
    access: 'old-access',
    expires: Date.now() - 1000,
  }));

  assert.equal(readWith, 'renewed-rr');
  assert.equal(usage.plan, 'AI Pro');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].path.id, 'gemini-app');
  assert.equal(saved[0].body.access, 'renewed-rr');
  assert.equal(saved[0].body.type, 'oauth');
  assert.ok(saved[0].body.expires > Date.now());
});

test('a failed read says why without windows, and a plan that can’t be read leaves them standing', async () => {
  const failed = await createMagpiePlugin({
    fetchGoogleQuota: async () => {
      throw Object.assign(new Error('Google turned this token away'), { code: 'QUOTA_UPSTREAM_REJECTED' });
    },
  })({}).then((hooks) => hooks.auth.usage(async () => ({
    type: 'oauth',
    refresh: 'r',
    access: 'a',
    expires: Date.now() + 600_000,
  })));
  assert.equal(failed.error, 'QUOTA_UPSTREAM_REJECTED');
  assert.equal(failed.windows, undefined);

  const signedOut = await createMagpiePlugin({})({}).then((hooks) => hooks.auth.usage(async () => ({ type: 'api', key: 'x' })));
  assert.equal(signedOut.signIn, 'kept');
  assert.equal(signedOut.error, 'not signed in');

  // a plan that can't be read leaves the windows standing
  const partial = await createMagpiePlugin({
    fetchGoogleQuota: async () => ({ payload: usagePayload([{ label: 'Current usage', used: 12 }]) }),
    fetchGoogleSubscription: async () => {
      throw new Error('GetUserStatus failed');
    },
  })({}).then((hooks) => hooks.auth.usage(async () => ({
    type: 'oauth',
    refresh: 'r',
    access: 'a',
    expires: Date.now() + 600_000,
  })));
  assert.equal(partial.plan, undefined);
  assert.equal(partial.windows.length, 1);
  assert.equal(partial.windows[0].name, 'Current usage');
  assert.equal(Math.round(partial.windows[0].used), 12);
});

test('the provider says it tells its usage', async () => {
  const hooks = await plugin()({});
  assert.equal(typeof hooks.auth.usage, 'function');
});

// ---- the search model ---------------------------------------------------------

test('magpie’s searcher is a model of its own, named, text-only, marked searches', async () => {
  const hooks = await plugin()({});
  const cfg = {};
  await hooks.config(cfg);
  const search = cfg.provider[PROVIDER_ID].models['gemini-search'];
  assert.equal(search.name, 'Gemini 4 Hydrogen Web Search');
  assert.equal(search.searches, true);
  // the levels Settings offers beside the searcher, which also raise its reply room
  assert.deepEqual(Object.keys(search.variants), ['low', 'medium', 'high']);
  assert.equal(search.tool_call, false);
  assert.deepEqual(search.modalities.input, ['text']);
  assert.equal(search.id, undefined, 'no id: the wire keeps gemini-search, which is how a search turn is told apart');
  assert.deepEqual(search.limit, OPENCODE_MODELS['gemini-hydrogen'].limit);

  // the tier narrows the chat models only, never the searcher
  const free = await plugin({ decodeSubscription: () => ({ tier: 'free' }), openTurn: () => turn([makeFrame('ok')]) })({});
  const { fetch } = await free.auth.loader(signedIn);
  await (await fetch(...post({ model: 'gemini-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] }))).json();
  const models = await free.provider.models({ models: { ...OPENCODE_MODELS, 'gemini-search': search } });
  assert.deepEqual(Object.keys(models), ['gemini-auto', 'gemini-search']);
});

test('a search turn is run by the native tool runner, not an ordinary chat turn', async () => {
  const runs = [];
  const fetch = await fetchOf({
    nativeToolRunner: async (req) => {
      runs.push(req);
      return { id: 'r1', model: req.body.model, content: 'grounded answer', annotations: [], calls: [] };
    },
  });
  const res = await fetch(...post({
    model: 'gemini-search',
    stream: false,
    messages: [{ role: 'user', content: 'who won' }],
  }));
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.choices[0].message.content, 'grounded answer');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].body.model, 'gemini-hydrogen');
  assert.equal(runs[0].body.native_search, true);
});

test('a search turn goes out as gemini-hydrogen with native search, and nothing else changes', async () => {
  const seen = [];
  const inner = async (input, init) => {
    seen.push(JSON.parse(init.body));
    return new Response('ok');
  };
  const { searchTurn } = await import('../plugin.mjs');

  // magpie's own search: model gemini-search, tools and a JSON format in the
  // way (which native search refuses), and a reasoning effort to leave alone
  await searchTurn(inner, `${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemini-search',
      stream: true,
      reasoning_effort: 'low',
      messages: [{ role: 'user', content: 'Find the Node.js docs page.' }],
      tools: [{ type: 'function', function: { name: 'read_file' } }],
      tool_choice: 'auto',
      parallel_tool_calls: true,
      response_format: { type: 'json_object' },
    }),
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].model, 'gemini-hydrogen');
  assert.equal(seen[0].native_search, true);
  assert.equal(seen[0].reasoning_effort, 'low', 'the level stays as the caller asked');
  assert.equal(seen[0].stream, true);
  for (const gone of ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format']) assert.equal(seen[0][gone], undefined);

  // a chat model is not touched
  await searchTurn(inner, `${VIRTUAL_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-hydrogen', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
  });
  assert.equal(seen[1].model, 'gemini-hydrogen');
  assert.equal(seen[1].native_search, undefined);
});

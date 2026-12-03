// magpie runs every function a plugin module exports as a plugin, so this
// module exports one, as a default, and nothing else. The plugin lives in
// plugin.mjs (so tests can stub the transport); the provider itself is the
// OpenCode extension beside this one, loaded from source, not from npm.
import { createMagpiePlugin } from './plugin.mjs';

export default createMagpiePlugin();

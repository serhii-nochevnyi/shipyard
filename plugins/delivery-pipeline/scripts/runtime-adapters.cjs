'use strict';

// Runtime-owned concrete palettes. The canonical policy owns the role grids and
// evidence rules; each runtime names its own pinned native model keys. Claude's
// keys are intentionally not translations of Codex's Luna/Sol vocabulary.
// Astra remains registered for compatibility, but is not selected by the grid.

const CI_FIX_ASTRA_PROFILE = 'ci-fix-astra-pilot';
const CI_FIX_ASTRA_MARKER = CI_FIX_ASTRA_PROFILE + '.json';
const CI_FIX_ASTRA_BYTES = JSON.stringify({ profile: CI_FIX_ASTRA_PROFILE, version: 1 }) + '\n';
const ciFixAstraPilot = require('node:fs').existsSync(require('node:path').join(__dirname, CI_FIX_ASTRA_MARKER));

const CI_FIX_ASTRA_MODEL = 'gpt-6.3-astra';

const CODEX_MODEL_IDS = Object.freeze({
  ...(ciFixAstraPilot ? { astra63: CI_FIX_ASTRA_MODEL } : {}),
  luna: 'gpt-6-luna',
  astra: 'gpt-6-astra',
  sol: 'gpt-6.2-sol',
});

const CLAUDE_MODEL_ALIASES = Object.freeze({
  sonnet: 'claude-sonnet-5-6',
  opus: 'claude-opus-5-6',
  fable: 'fable',
});

const ACTIVE_POLICY_VERSION = 'adr-014.v10';
const ACTIVE_PALETTES = Object.freeze({ codex: CODEX_MODEL_IDS, claude: CLAUDE_MODEL_ALIASES });

function recordedPolicyFor(version, activePolicyIdentity) {
  if (activePolicyIdentity && version === activePolicyIdentity.policy_version && version === ACTIVE_POLICY_VERSION) {
    return Object.freeze({
      policy_version: version,
      policy_hash: activePolicyIdentity.policy_hash,
      palettes: ACTIVE_PALETTES,
    });
  }
  return undefined;
}

function recordedPalette(version, runtime) {
  return version === ACTIVE_POLICY_VERSION ? ACTIVE_PALETTES[runtime] : undefined;
}

function modelFor(runtime, modelKey) {
  const map = runtime === 'codex' ? CODEX_MODEL_IDS : runtime === 'claude' ? CLAUDE_MODEL_ALIASES : null;
  return map && Object.prototype.hasOwnProperty.call(map, modelKey) ? map[modelKey] : undefined;
}

function matchesModelObservation(runtime, observed, applied) {
  if (typeof observed !== 'string' || typeof applied !== 'string') return false;
  if (runtime === 'claude' && applied === 'fable') return /^claude-fable-[A-Za-z0-9]+(?:[-.][A-Za-z0-9]+)*$/.test(observed);
  return observed === applied;
}

const RUNTIME_ADAPTERS = Object.freeze({
  codex: Object.freeze({
    runtime: 'codex',
    modelFor: (modelKey) => modelFor('codex', modelKey),
    models: CODEX_MODEL_IDS,
  }),
  claude: Object.freeze({
    runtime: 'claude',
    modelFor: (modelKey) => modelFor('claude', modelKey),
    models: CLAUDE_MODEL_ALIASES,
  }),
});

function adapterForRuntime(runtime) {
  return Object.prototype.hasOwnProperty.call(RUNTIME_ADAPTERS, runtime)
    ? RUNTIME_ADAPTERS[runtime]
    : null;
}

// Export the adapter catalog as read-only compatibility data. Canonical policy
// resolution captures its own mapping snapshot and never dispatches through
// these replaceable entrypoints.
module.exports = Object.freeze({
  CI_FIX_ASTRA_PROFILE, CI_FIX_ASTRA_MARKER, CI_FIX_ASTRA_BYTES, CI_FIX_ASTRA_MODEL, ciFixAstraPilot,
  recordedPalette,
  recordedPolicyFor,
  CODEX_MODEL_IDS,
  CLAUDE_MODEL_ALIASES,
  RUNTIME_ADAPTERS,
  adapterForRuntime,
  matchesModelObservation,
  modelFor,
});

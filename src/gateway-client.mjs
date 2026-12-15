/**
 * Webin Studio Cloud / AI / SaaS Outage Radar Edge Gateway Client (zero-dep Node 20 fetch).
 *
 * Authentication waterfall:
 *  1. Direct API key (`WEBIN_API_KEY` secret / `webin-api-key` input) -> full uncapped /v1/status/* access
 *  2. Zero-config automatic free trial (`POST /v1/trial-key`, 25 calls / 24h across all 118 APIs)
 *  3. Graceful live preview fallback (`/v1/preview/status/*`) if 402/429 trial cap is reached
 */

export const DEFAULT_API_BASE_URL = 'https://webinstudio-cloud-status-api.thenthenthen.workers.dev';
export const POLAR_PRO_UPGRADE_URL = 'https://buy.polar.sh/polar_cl_97McTbxJFyqKeW2kDPBGeaOxA2OtVDEKLjIZ00KV52K';
export const LOW_TRIAL_THRESHOLD = 5;
export const AUTH_STACK_BATCH_SIZE = 10;
export const PREVIEW_STACK_BATCH_SIZE = 6;

const USER_AGENT =
  'webinstudio-ai-stack-health-gate-action/1.0.0 (+https://github.com/webinstudio-plugins/ai-stack-health-gate-action)';

export const SUPPORTED_VENDORS = [
  'openai',
  'anthropic',
  'cloudflare',
  'vercel',
  'netlify',
  'digitalocean',
  'render',
  'hashicorp',
  'github',
  'sentry',
  'npm',
  'pypi',
  'linear',
  'atlassian',
  'discord',
  'stripe',
  'twilio',
  'supabase',
  'mongodb',
  'snowflake',
];

export const DEFAULT_STACK_VENDORS = [
  'openai',
  'anthropic',
  'cloudflare',
  'github',
  'stripe',
  'vercel',
];

const VENDOR_ALIASES = new Map([
  ['chatgpt', 'openai'],
  ['gpt', 'openai'],
  ['openai-api', 'openai'],
  ['claude', 'anthropic'],
  ['claude-api', 'anthropic'],
  ['cf', 'cloudflare'],
  ['workers', 'cloudflare'],
  ['cloudflare-workers', 'cloudflare'],
  ['zeit', 'vercel'],
  ['nextjs', 'vercel'],
  ['netlify-edge', 'netlify'],
  ['do', 'digitalocean'],
  ['droplets', 'digitalocean'],
  ['render-cloud', 'render'],
  ['hcp', 'hashicorp'],
  ['terraform', 'hashicorp'],
  ['vault', 'hashicorp'],
  ['gh', 'github'],
  ['github-actions', 'github'],
  ['sentry-io', 'sentry'],
  ['npmjs', 'npm'],
  ['node-registry', 'npm'],
  ['python', 'pypi'],
  ['pip', 'pypi'],
  ['python-org', 'pypi'],
  ['linear-app', 'linear'],
  ['jira', 'atlassian'],
  ['confluence', 'atlassian'],
  ['bitbucket', 'atlassian'],
  ['discord-api', 'discord'],
  ['stripe-api', 'stripe'],
  ['stripe-payments', 'stripe'],
  ['sendgrid', 'twilio'],
  ['twilio-api', 'twilio'],
  ['supa', 'supabase'],
  ['supabase-db', 'supabase'],
  ['mongo', 'mongodb'],
  ['atlas', 'mongodb'],
  ['mongodb-atlas', 'mongodb'],
  ['snowflake-db', 'snowflake'],
]);

const SUPPORTED_SET = new Set(SUPPORTED_VENDORS);

export function parseVendorList(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return [...DEFAULT_STACK_VENDORS];
  if (str.toLowerCase() === 'all') return [...SUPPORTED_VENDORS];

  const tokens = str
    .split(/[\s,]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0) return [...DEFAULT_STACK_VENDORS];

  const resolved = [];
  const seen = new Set();
  const unknown = [];

  for (const token of tokens) {
    if (token === 'all') {
      for (const slug of SUPPORTED_VENDORS) {
        if (!seen.has(slug)) {
          seen.add(slug);
          resolved.push(slug);
        }
      }
      continue;
    }
    const canonical = SUPPORTED_SET.has(token) ? token : VENDOR_ALIASES.get(token);
    if (!canonical) {
      unknown.push(token);
      continue;
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      resolved.push(canonical);
    }
  }

  if (unknown.length > 0) {
    throw new Error(
      `Unsupported vendor(s): ${unknown.join(', ')}. Supported 20 vendors: ${SUPPORTED_VENDORS.join(', ')} (or "all").`
    );
  }

  return resolved;
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) {
    out.push(arr.slice(i, i + size));
  }
  return out;
}

async function safeReadJson(res) {
  const txt = await res.text();
  try {
    return JSON.parse(txt);
  } catch {
    return { raw: txt.slice(0, 400) };
  }
}

export class CloudStatusGatewayClient {
  constructor({
    apiKey = '',
    baseUrl = DEFAULT_API_BASE_URL,
    clientId = '',
    fetchImpl = globalThis.fetch,
    log = () => {},
  } = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.baseUrl = String(baseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    const defaultClientId = process.env.GITHUB_REPOSITORY ? `github:${process.env.GITHUB_REPOSITORY}` : '';
    this.clientId = String(clientId || defaultClientId).trim();
    this.fetchImpl = fetchImpl;
    this.log = log;

    this.authMode = this.apiKey ? 'api-key' : 'uninitialized';
    this.trialRemaining = null;
    this.trialCallsIncluded = null;
    this.trialExpiresAt = null;
    this.quotaExhausted = false;
    this.quotaStatusCode = null;
    this.upgradeUrl = POLAR_PRO_UPGRADE_URL;
    this.apiCallsMade = 0;
    this.previewCallsMade = 0;
    this.warnings = [];
  }

  get shouldShowUpgradePrompt() {
    if (this.authMode === 'api-key' && !this.quotaExhausted) return false;
    if (this.quotaExhausted || this.authMode === 'preview-fallback') return true;
    if (
      this.authMode === 'free-trial' &&
      this.trialRemaining !== null &&
      this.trialRemaining <= LOW_TRIAL_THRESHOLD
    ) {
      return true;
    }
    return false;
  }

  _captureHeaders(res) {
    const mode = res.headers?.get?.('x-webin-auth-mode');
    if (mode && this.authMode !== 'preview-fallback') {
      if (mode === 'free-trial') {
        this.authMode = 'free-trial';
      } else if (mode === 'api-key' || mode === 'direct-key' || mode === 'polar') {
        this.authMode = 'api-key';
      }
    }
    const rem = res.headers?.get?.('x-webin-trial-remaining');
    if (rem !== null && rem !== undefined && rem !== '') {
      const n = Number(rem);
      if (Number.isFinite(n)) this.trialRemaining = n;
    }
    const upg = res.headers?.get?.('x-webin-upgrade-url');
    if (upg && upg.startsWith('http')) {
      this.upgradeUrl = upg;
    }
  }

  async ensureAuth() {
    if (this.apiKey) {
      if (this.authMode === 'uninitialized') this.authMode = 'api-key';
      return;
    }
    if (this.authMode === 'preview-fallback') return;

    const url = `${this.baseUrl}/v1/trial-key`;
    try {
      const headers = {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      };
      if (this.clientId) {
        headers['X-Webin-Client-Id'] = this.clientId;
      }
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
      });
      this._captureHeaders(res);
      const body = await safeReadJson(res);

      if (res.ok && body?.ok && body?.apiKey) {
        this.apiKey = String(body.apiKey);
        this.authMode = 'free-trial';
        this.trialCallsIncluded = Number(body.callsIncluded) || 25;
        this.trialRemaining = this.trialRemaining ?? this.trialCallsIncluded;
        this.trialExpiresAt = body.expiresAt || null;
        if (body?.upgrade?.polarAllAccess19) {
          this.upgradeUrl = body.upgrade.polarAllAccess19;
        }
        return;
      }

      if (res.status === 402 || res.status === 429) {
        this.quotaExhausted = true;
        this.quotaStatusCode = res.status;
        this.authMode = 'preview-fallback';
        this.warnings.push(
          `Free trial provisioning returned HTTP ${res.status} (${body?.code || 'quota_limit'}). Falling back to live /v1/preview/status/* mode.`
        );
        return;
      }

      this.authMode = 'preview-fallback';
      this.warnings.push(
        `Free trial provisioning unavailable (HTTP ${res.status}). Falling back to live preview mode.`
      );
    } catch (err) {
      this.authMode = 'preview-fallback';
      this.warnings.push(
        `Trial key network error (${err instanceof Error ? err.message : String(err)}). Using preview mode.`
      );
    }
  }

  async _callRoute(routeSlug, queryParams = {}) {
    await this.ensureAuth();
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        qs.set(k, String(v));
      }
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';

    if (this.authMode !== 'preview-fallback') {
      const paidUrl = `${this.baseUrl}/v1/status/${routeSlug}${suffix}`;
      const res = await this.fetchImpl(paidUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Webin-Api-Key': this.apiKey,
          'User-Agent': USER_AGENT,
        },
      });
      this._captureHeaders(res);
      const body = await safeReadJson(res);

      if (res.ok && body?.ok) {
        this.apiCallsMade += 1;
        return body;
      }

      if (res.status === 402 || res.status === 429) {
        this.quotaExhausted = true;
        this.quotaStatusCode = res.status;
        this.authMode = 'preview-fallback';
        this.trialRemaining = 0;
        if (body?.upgrade?.polarDirectApiKey) {
          this.upgradeUrl = body.upgrade.polarDirectApiKey;
        }
        this.warnings.push(
          `Gateway returned HTTP ${res.status} (${body?.reason || body?.code || 'quota_exceeded'}). Switching gracefully to /v1/preview/status/${routeSlug}.`
        );
      } else {
        throw new Error(
          `Gateway /v1/status/${routeSlug} failed (HTTP ${res.status}): ${body?.message || body?.error || 'unknown error'}`
        );
      }
    }

    const previewUrl = `${this.baseUrl}/v1/preview/status/${routeSlug}${suffix}`;
    const prevRes = await this.fetchImpl(previewUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    });
    this.previewCallsMade += 1;
    const prevBody = await safeReadJson(prevRes);
    if (!prevRes.ok) {
      throw new Error(
        `Gateway /v1/preview/status/${routeSlug} failed (HTTP ${prevRes.status}): ${prevBody?.message || prevBody?.error || 'unknown error'}`
      );
    }
    if (prevBody?._upgrade?.polarDirectApiKey) {
      this.upgradeUrl = prevBody._upgrade.polarDirectApiKey;
    }
    return prevBody?.data || prevBody;
  }

  async fetchAiFailover(preferredLlm = 'anthropic') {
    const pref = String(preferredLlm || 'anthropic').trim().toLowerCase() === 'openai' ? 'openai' : 'anthropic';
    return this._callRoute('ai-failover', { preferred_llm: pref });
  }

  async fetchStackHealth(vendors) {
    const list = Array.isArray(vendors) ? vendors : parseVendorList(vendors);
    await this.ensureAuth();

    const batchSize =
      this.authMode === 'preview-fallback' ? PREVIEW_STACK_BATCH_SIZE : AUTH_STACK_BATCH_SIZE;
    const chunks = chunkArray(list, batchSize);
    const reports = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      const beforeMode = this.authMode;
      const report = await this._callRoute('stack-health', { vendors: chunk.join(',') });

      // If mid-batch fallback to preview occurred on a >6 vendor chunk, re-fetch missing tail cleanly
      if (
        beforeMode !== 'preview-fallback' &&
        this.authMode === 'preview-fallback' &&
        chunk.length > PREVIEW_STACK_BATCH_SIZE &&
        Array.isArray(report?.vendors) &&
        report.vendors.length < chunk.length
      ) {
        reports.push(report);
        const tail = chunk.slice(PREVIEW_STACK_BATCH_SIZE);
        for (const tailChunk of chunkArray(tail, PREVIEW_STACK_BATCH_SIZE)) {
          reports.push(await this._callRoute('stack-health', { vendors: tailChunk.join(',') }));
        }
      } else {
        reports.push(report);
      }
    }

    return reports;
  }

  async probeEndpoint(url) {
    const clean = String(url || '').trim();
    if (!clean) return null;
    if (!/^https?:\/\//i.test(clean)) {
      throw new Error(`Invalid probe-url "${clean}": must start with https:// or http://`);
    }
    return this._callRoute('endpoint-probe', { url: clean });
  }

  getMeta() {
    return {
      authMode: this.authMode === 'uninitialized' ? 'none' : this.authMode,
      trialRemaining: this.trialRemaining,
      trialCallsIncluded: this.trialCallsIncluded,
      trialExpiresAt: this.trialExpiresAt,
      quotaExhausted: this.quotaExhausted,
      quotaStatusCode: this.quotaStatusCode,
      shouldShowUpgradePrompt: this.shouldShowUpgradePrompt,
      upgradeUrl: this.upgradeUrl,
      apiCallsMade: this.apiCallsMade,
      previewCallsMade: this.previewCallsMade,
      warnings: [...this.warnings],
    };
  }
}

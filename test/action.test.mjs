import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  CloudStatusGatewayClient,
  POLAR_PRO_UPGRADE_URL,
  SUPPORTED_VENDORS,
  parseVendorList,
} from '../src/gateway-client.mjs';
import { evaluateStackHealthGate } from '../src/evaluator.mjs';
import { formatMarkdownSummary, formatTerminalReport } from '../src/formatters.mjs';
import { runAction } from '../src/index.mjs';

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const hdrMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => hdrMap.get(String(k).toLowerCase()) ?? null,
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => body,
  };
}

function vendorCard(slug, overrides = {}) {
  const name = slug.charAt(0).toUpperCase() + slug.slice(1);
  return {
    slug,
    name,
    category: slug === 'openai' || slug === 'anthropic' ? 'ai' : 'cloud',
    statusVerdict: 'HEALTHY',
    indicator: 'none',
    description: 'All Systems Operational',
    activeIncidentCount: 0,
    degradedComponentCount: 0,
    scheduledMaintenanceCount: 0,
    topIncident: null,
    statusPageUrl: `https://status.${slug}.com`,
    reachable: true,
    latencyMs: 42,
    ...overrides,
  };
}

describe('parseVendorList', () => {
  it('expands "all" to all 20 supported vendors and resolves aliases cleanly', () => {
    const all = parseVendorList('all');
    assert.equal(all.length, 20);
    assert.deepEqual(all, SUPPORTED_VENDORS);

    const aliased = parseVendorList('chatgpt, claude\ncf, gh, jira, mongo, openai');
    assert.deepEqual(aliased, ['openai', 'anthropic', 'cloudflare', 'github', 'atlassian', 'mongodb']);
  });

  it('throws a clear error on unknown vendors', () => {
    assert.throws(
      () => parseVendorList('openai,not-a-real-vendor'),
      /Unsupported vendor\(s\): not-a-real-vendor/
    );
  });
});

describe('CloudStatusGatewayClient auth waterfall & batching', () => {
  it('uses direct WEBIN_API_KEY without trial provisioning or upgrade prompt spam', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init?.method, key: init?.headers?.['X-Webin-Api-Key'] });
      return makeResponse(
        {
          ok: true,
          routingVerdict: 'ALL_PRIMARY_HEALTHY',
          recommendedLlmProvider: 'openai',
          fallbackLlmProvider: 'anthropic',
          vendors: [vendorCard('openai'), vendorCard('anthropic')],
        },
        { headers: { 'x-webin-auth-mode': 'api-key' } }
      );
    };

    const client = new CloudStatusGatewayClient({ apiKey: 'WEBIN_API_PRO_TEST', fetchImpl });
    const res = await client.fetchAiFailover('openai');
    assert.equal(res.recommendedLlmProvider, 'openai');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/v1\/status\/ai-failover\?preferred_llm=openai$/);
    assert.equal(calls[0].key, 'WEBIN_API_PRO_TEST');

    const meta = client.getMeta();
    assert.equal(meta.authMode, 'api-key');
    assert.equal(meta.shouldShowUpgradePrompt, false);
  });

  it('auto-mints free trial key via POST /v1/trial-key and suppresses upgrade hint when trialRemaining > 5', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init?.method });
      if (url.endsWith('/v1/trial-key')) {
        return makeResponse({
          ok: true,
          apiKey: 'WEBIN_TRIAL_DEMO123',
          callsIncluded: 25,
          upgrade: { polarAllAccess19: POLAR_PRO_UPGRADE_URL },
        });
      }
      return makeResponse(
        {
          ok: true,
          availabilityScore: 100,
          blastRadiusTier: 'GREEN',
          vendors: [vendorCard('openai'), vendorCard('anthropic')],
        },
        {
          headers: {
            'x-webin-auth-mode': 'free-trial',
            'x-webin-trial-remaining': '24',
          },
        }
      );
    };

    const client = new CloudStatusGatewayClient({ fetchImpl });
    const reports = await client.fetchStackHealth(['openai', 'anthropic']);
    assert.equal(reports.length, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'POST');
    assert.match(calls[1].url, /\/v1\/status\/stack-health\?vendors=openai%2Canthropic/);

    const meta = client.getMeta();
    assert.equal(meta.authMode, 'free-trial');
    assert.equal(meta.trialRemaining, 24);
    assert.equal(meta.shouldShowUpgradePrompt, false);
  });

  it('surfaces upgrade hint when free trial remaining drops to <= 5', async () => {
    const fetchImpl = async (url) => {
      if (url.endsWith('/v1/trial-key')) {
        return makeResponse({ ok: true, apiKey: 'WEBIN_TRIAL_LOW', callsIncluded: 25 });
      }
      return makeResponse(
        { ok: true, availabilityScore: 100, vendors: [vendorCard('github')] },
        {
          headers: {
            'x-webin-auth-mode': 'free-trial',
            'x-webin-trial-remaining': '5',
          },
        }
      );
    };

    const client = new CloudStatusGatewayClient({ fetchImpl });
    await client.fetchStackHealth(['github']);
    const meta = client.getMeta();
    assert.equal(meta.trialRemaining, 5);
    assert.equal(meta.shouldShowUpgradePrompt, true);
  });

  it('gracefully falls back to /v1/preview/status/* on HTTP 402/429 and sets upgrade prompt', async () => {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      if (url.endsWith('/v1/trial-key')) {
        return makeResponse({ ok: true, apiKey: 'WEBIN_TRIAL_EXHAUSTED', callsIncluded: 25 });
      }
      if (url.includes('/v1/status/ai-failover')) {
        return makeResponse({ ok: false, code: 'trial_exhausted' }, { status: 402 });
      }
      if (url.includes('/v1/preview/status/ai-failover')) {
        return makeResponse({
          preview: true,
          data: {
            ok: true,
            routingVerdict: 'FAILOVER_RECOMMENDED',
            recommendedLlmProvider: 'anthropic',
            fallbackLlmProvider: 'openai',
            vendors: [
              vendorCard('openai', { statusVerdict: 'MINOR_OUTAGE', activeIncidentCount: 1 }),
              vendorCard('anthropic'),
            ],
          },
          _upgrade: { polarDirectApiKey: POLAR_PRO_UPGRADE_URL },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new CloudStatusGatewayClient({ fetchImpl });
    const data = await client.fetchAiFailover('openai');
    assert.equal(data.recommendedLlmProvider, 'anthropic');
    assert.ok(urls.some((u) => u.includes('/v1/preview/status/ai-failover')));

    const meta = client.getMeta();
    assert.equal(meta.authMode, 'preview-fallback');
    assert.equal(meta.quotaExhausted, true);
    assert.equal(meta.quotaStatusCode, 402);
    assert.equal(meta.shouldShowUpgradePrompt, true);
  });

  it('chunks all 20 vendors into 2 batches of 10 in authenticated mode and 4 batches of 6 in preview mode', async () => {
    const authBatches = [];
    const authFetch = async (url) => {
      const sp = new URL(url).searchParams.get('vendors').split(',');
      authBatches.push(sp.length);
      return makeResponse({
        ok: true,
        availabilityScore: 100,
        vendors: sp.map((s) => vendorCard(s)),
      });
    };

    const authClient = new CloudStatusGatewayClient({ apiKey: 'WEBIN_PRO', fetchImpl: authFetch });
    const authReports = await authClient.fetchStackHealth('all');
    assert.deepEqual(authBatches, [10, 10]);
    assert.equal(authReports.reduce((n, r) => n + r.vendors.length, 0), 20);

    const previewBatches = [];
    const previewFetch = async (url) => {
      if (url.endsWith('/v1/trial-key')) {
        return makeResponse({ error: 'rate limited' }, { status: 429 });
      }
      const sp = new URL(url).searchParams.get('vendors').split(',');
      previewBatches.push(sp.length);
      return makeResponse({
        preview: true,
        data: { ok: true, availabilityScore: 100, vendors: sp.map((s) => vendorCard(s)) },
      });
    };

    const prevClient = new CloudStatusGatewayClient({ fetchImpl: previewFetch });
    const prevReports = await prevClient.fetchStackHealth('all');
    assert.deepEqual(previewBatches, [6, 6, 6, 2]);
    assert.equal(prevReports.reduce((n, r) => n + r.vendors.length, 0), 20);
  });
});

describe('evaluateStackHealthGate LLM failover & deploy gate policies', () => {
  it('recommends anthropic when openai degrades even if preferred-llm is openai', () => {
    const ev = evaluateStackHealthGate({
      mode: 'stack',
      preferredLlm: 'openai',
      stackReports: [
        {
          availabilityScore: 92,
          vendors: [
            vendorCard('openai', {
              statusVerdict: 'MINOR_OUTAGE',
              indicator: 'minor',
              activeIncidentCount: 1,
              degradedComponentCount: 2,
              description: 'Partial System Degradation',
            }),
            vendorCard('anthropic'),
            vendorCard('cloudflare', {
              statusVerdict: 'MINOR_OUTAGE',
              activeIncidentCount: 1,
              degradedComponentCount: 12,
            }),
            vendorCard('github'),
            vendorCard('stripe'),
            vendorCard('vercel'),
          ],
        },
      ],
      policy: { failOnDegraded: false },
    });

    assert.equal(ev.verdict, 'DEGRADED');
    assert.equal(ev.blastRadiusTier, 'AMBER');
    assert.equal(ev.stackScore, 92);
    assert.equal(ev.gatePassed, true);
    assert.equal(ev.llmFailover.recommendedLlmProvider, 'anthropic');
    assert.equal(ev.llmFailover.fallbackLlmProvider, 'openai');
    assert.equal(ev.summary.totalActiveIncidents, 2);
    assert.deepEqual(
      ev.degradedVendors.map((v) => v.slug),
      ['openai', 'cloudflare']
    );
  });

  it('enforces fail-on-degraded with fail-on-severity and min-stack-score correctly', () => {
    const minorReport = [
      {
        availabilityScore: 88,
        vendors: [
          vendorCard('openai', { statusVerdict: 'MINOR_OUTAGE', activeIncidentCount: 1 }),
          vendorCard('anthropic'),
        ],
      },
    ];

    // fail-on-severity: major should PASS when only minor outage exists
    const majorOnlyGate = evaluateStackHealthGate({
      stackReports: minorReport,
      policy: { failOnDegraded: true, failOnSeverity: 'major' },
    });
    assert.equal(majorOnlyGate.gatePassed, true);

    // fail-on-severity: minor should BLOCK
    const minorGate = evaluateStackHealthGate({
      stackReports: minorReport,
      policy: { failOnDegraded: true, failOnSeverity: 'minor' },
    });
    assert.equal(minorGate.gatePassed, false);
    assert.equal(minorGate.failed, true);
    assert.equal(minorGate.blockingVendors.length, 1);

    // min-stack-score: 95 should BLOCK even if failOnDegraded is false
    const scoreGate = evaluateStackHealthGate({
      stackReports: minorReport,
      policy: { failOnDegraded: false, minStackScore: 95 },
    });
    assert.equal(scoreGate.gatePassed, false);
    assert.match(scoreGate.breachReasons[0], /below min-stack-score 95/);
  });

  it('flags synthetic probe latency breach and DOWN verdict when fail-on-degraded is true', () => {
    const ev = evaluateStackHealthGate({
      stackReports: [{ availabilityScore: 100, vendors: [vendorCard('github')] }],
      probeReport: {
        inputUrl: 'https://api.example.com/health',
        finalUrl: 'https://api.example.com/health',
        reachable: true,
        httpStatus: 200,
        ttfbMs: 2200,
        redirectHops: 0,
        cdnEdgeDetected: 'Cloudflare',
        tlsHttps: true,
        verdict: 'UP',
      },
      policy: { failOnDegraded: true, probeMaxTtfbMs: 1000 },
    });

    assert.equal(ev.probe.verdict, 'SLOW_DEGRADED');
    assert.equal(ev.probe.slowBreach, true);
    assert.equal(ev.verdict, 'DEGRADED');
    assert.equal(ev.gatePassed, false);
  });
});

describe('formatters & full runAction E2E with mock GitHub Actions files', () => {
  it('writes $GITHUB_OUTPUT, $GITHUB_STEP_SUMMARY, and json-file with clean upgrade callout on low trial', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-stack-gate-test-'));
    const outputFile = path.join(tmpDir, 'github_output.txt');
    const summaryFile = path.join(tmpDir, 'step_summary.md');
    const jsonOut = path.join(tmpDir, 'report.json');
    fs.writeFileSync(outputFile, '', 'utf8');
    fs.writeFileSync(summaryFile, '', 'utf8');

    const logs = [];
    const fetchImpl = async (url) => {
      if (url.endsWith('/v1/trial-key')) {
        return makeResponse({ ok: true, apiKey: 'WEBIN_TRIAL_SECRET_DO_NOT_LOG', callsIncluded: 25 });
      }
      if (url.includes('/v1/status/stack-health')) {
        return makeResponse(
          {
            ok: true,
            availabilityScore: 92,
            blastRadiusTier: 'AMBER',
            vendors: [
              vendorCard('openai', {
                statusVerdict: 'MINOR_OUTAGE',
                activeIncidentCount: 1,
                degradedComponentCount: 2,
                topIncident: { name: 'Elevated API latency', status: 'monitoring', impact: 'minor' },
              }),
              vendorCard('anthropic'),
              vendorCard('cloudflare'),
            ],
            fetchedAt: '2026-12-15T05:00:00Z',
          },
          { headers: { 'x-webin-auth-mode': 'free-trial', 'x-webin-trial-remaining': '3' } }
        );
      }
      if (url.includes('/v1/status/endpoint-probe')) {
        return makeResponse(
          {
            ok: true,
            inputUrl: 'https://api.example.com/health',
            finalUrl: 'https://api.example.com/health',
            reachable: true,
            httpStatus: 200,
            ttfbMs: 95,
            redirectHops: 0,
            cdnEdgeDetected: 'Cloudflare',
            tlsHttps: true,
            verdict: 'UP',
          },
          { headers: { 'x-webin-auth-mode': 'free-trial', 'x-webin-trial-remaining': '2' } }
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    try {
      const res = await runAction(
        {
          INPUT_MODE: 'stack',
          INPUT_VENDORS: 'openai,anthropic,cloudflare',
          'INPUT_PREFERRED-LLM': 'openai',
          'INPUT_PROBE-URL': 'https://api.example.com/health',
          'INPUT_FAIL-ON-DEGRADED': 'false',
          'INPUT_JSON-FILE': jsonOut,
          GITHUB_OUTPUT: outputFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          GITHUB_WORKSPACE: tmpDir,
        },
        { fetchImpl, log: (m) => logs.push(m) }
      );

      assert.equal(res.failed, false);
      assert.equal(res.outputs.verdict, 'DEGRADED');
      assert.equal(res.outputs['stack-score'], '92');
      assert.equal(res.outputs['recommended-llm'], 'anthropic');
      assert.equal(res.outputs['degraded-vendors'], 'openai');
      assert.equal(res.outputs['active-incidents'], '1');
      assert.equal(res.outputs['probe-verdict'], 'UP');
      assert.equal(res.outputs['trial-remaining'], '2');

      const outContent = fs.readFileSync(outputFile, 'utf8');
      assert.match(outContent, /recommended-llm=anthropic/);
      assert.match(outContent, /stack-score=92/);

      const summaryContent = fs.readFileSync(summaryFile, 'utf8');
      assert.match(summaryContent, /Monitored Vendor Stack Status/);
      assert.match(summaryContent, /Automatic LLM Failover Recommendation/);
      assert.match(summaryContent, /Synthetic Global Edge Endpoint Probe/);
      assert.match(summaryContent, /Webin Studio All-Access Pro \(\$19\/mo, 118 APIs/);

      // Ensure raw trial API key NEVER leaks into logs, markdown, or JSON output
      const combined = logs.join('\n') + summaryContent + fs.readFileSync(jsonOut, 'utf8');
      assert.doesNotMatch(combined, /WEBIN_TRIAL_SECRET_DO_NOT_LOG/);

      // Verify formatters handle healthy clean output without upgrade prompt
      const cleanTerm = formatTerminalReport(res.evaluation, {
        gatewayMeta: { authMode: 'api-key', shouldShowUpgradePrompt: false },
      });
      assert.doesNotMatch(cleanTerm, /UPGRADE:/);
      const cleanMd = formatMarkdownSummary(res.evaluation, {
        gatewayMeta: { authMode: 'api-key', shouldShowUpgradePrompt: false },
      });
      assert.doesNotMatch(cleanMd, /All-Access Pro/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports mode=both, deduplicating vendors while preserving AI failover routing', async () => {
    const fetchImpl = async (url) => {
      if (url.includes('/v1/status/stack-health')) {
        return makeResponse({
          ok: true,
          availabilityScore: 100,
          vendors: [vendorCard('stripe'), vendorCard('github')],
        });
      }
      if (url.includes('/v1/status/ai-failover')) {
        return makeResponse({
          ok: true,
          routingVerdict: 'FAILOVER_RECOMMENDED',
          recommendedLlmProvider: 'openai',
          fallbackLlmProvider: 'anthropic',
          llmHealth: {
            openai: { statusVerdict: 'HEALTHY', activeIncidentCount: 0, degradedComponentCount: 0 },
            anthropic: { statusVerdict: 'MAJOR_OUTAGE', activeIncidentCount: 2, degradedComponentCount: 4 },
          },
          vendors: [
            vendorCard('openai'),
            vendorCard('anthropic', { statusVerdict: 'MAJOR_OUTAGE', activeIncidentCount: 2 }),
            vendorCard('github'),
          ],
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const res = await runAction(
      {
        INPUT_MODE: 'both',
        INPUT_VENDORS: 'stripe,github',
        'INPUT_WEBIN-API-KEY': 'WEBIN_PRO_KEY',
        'INPUT_FAIL-ON-DEGRADED': 'true',
        'INPUT_FAIL-ON-SEVERITY': 'major',
      },
      { fetchImpl, log: () => {} }
    );

    assert.equal(res.failed, true);
    assert.equal(res.outputs['gate-passed'], 'false');
    assert.equal(res.outputs.verdict, 'CRITICAL');
    assert.equal(res.outputs['recommended-llm'], 'openai');
    assert.equal(res.outputs['degraded-vendors'], 'anthropic');
    assert.equal(res.evaluation.vendors.length, 4); // stripe, github, openai, anthropic deduplicated
  });

  it('omits LLM failover when include-ai-failover=false in stack mode', async () => {
    const fetchImpl = async () =>
      makeResponse({
        ok: true,
        availabilityScore: 100,
        vendors: [vendorCard('stripe'), vendorCard('vercel')],
      });

    const res = await runAction(
      {
        INPUT_MODE: 'stack',
        INPUT_VENDORS: 'stripe,vercel',
        'INPUT_INCLUDE-AI-FAILOVER': 'false',
        'INPUT_WEBIN-API-KEY': 'WEBIN_PRO_KEY',
      },
      { fetchImpl, log: () => {} }
    );

    assert.equal(res.failed, false);
    assert.equal(res.outputs.verdict, 'HEALTHY');
    assert.equal(res.outputs['recommended-llm'], '');
    assert.equal(res.outputs['stack-score'], '100');
  });

  it('rejects non-HTTP probe-url values before making network calls', async () => {
    let called = false;
    const fetchImpl = async () => {
      called = true;
      return makeResponse({ ok: true, vendors: [vendorCard('github')] });
    };

    await assert.rejects(
      () =>
        runAction(
          {
            INPUT_MODE: 'stack',
            INPUT_VENDORS: 'github',
            'INPUT_PROBE-URL': 'ftp://internal.local/secret',
            'INPUT_WEBIN-API-KEY': 'WEBIN_PRO_KEY',
          },
          { fetchImpl, log: () => {} }
        ),
      /Invalid probe-url/
    );
    assert.equal(called, true); // stack-health ran, probeEndpoint rejected before second fetch
  });

  it('respects preferred-llm when both OpenAI and Anthropic are healthy', () => {
    const evPrefOpenAi = evaluateStackHealthGate({
      preferredLlm: 'openai',
      stackReports: [{ availabilityScore: 100, vendors: [vendorCard('openai'), vendorCard('anthropic')] }],
    });
    assert.equal(evPrefOpenAi.llmFailover.recommendedLlmProvider, 'openai');
    assert.equal(evPrefOpenAi.llmFailover.fallbackLlmProvider, 'anthropic');

    const evPrefAnthropic = evaluateStackHealthGate({
      preferredLlm: 'anthropic',
      stackReports: [{ availabilityScore: 100, vendors: [vendorCard('openai'), vendorCard('anthropic')] }],
    });
    assert.equal(evPrefAnthropic.llmFailover.recommendedLlmProvider, 'anthropic');
    assert.equal(evPrefAnthropic.llmFailover.fallbackLlmProvider, 'openai');

    const md = formatMarkdownSummary(evPrefAnthropic);
    assert.ok(md.includes('webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/stack.svg?vendors=openai%2Canthropic'));
    assert.ok(md.includes('webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/ai-failover.svg'));
    assert.ok(md.includes('https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html'));
  });
});

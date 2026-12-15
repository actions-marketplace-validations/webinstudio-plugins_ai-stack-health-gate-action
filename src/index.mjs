/**
 * Webin Studio AI Stack Health & LLM Failover Gate — Zero-Dependency Node 20 GitHub Action.
 * Zero node_modules required at runtime (<1s cold start on GitHub Actions runners).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateStackHealthGate } from './evaluator.mjs';
import { formatMarkdownSummary, formatTerminalReport } from './formatters.mjs';
import {
  CloudStatusGatewayClient,
  DEFAULT_API_BASE_URL,
  parseVendorList,
} from './gateway-client.mjs';
import { dispatchStackWebhookAlert } from './webhooks.mjs';

function getInput(env, name, defaultValue = '') {
  const hyphenKey = `INPUT_${name.toUpperCase()}`;
  const underscoreKey = `INPUT_${name.toUpperCase().replace(/-/g, '_')}`;
  const raw = env[hyphenKey] ?? env[underscoreKey];
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  return String(raw).trim();
}

function parseBoolInput(val, defaultValue = false) {
  if (val === undefined || val === null || val === '') return defaultValue;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'y'].includes(s)) return true;
  if (['false', '0', 'no', 'n'].includes(s)) return false;
  return defaultValue;
}

function parseOptionalNumber(val, defaultValue = null) {
  if (val === undefined || val === null || String(val).trim() === '') return defaultValue;
  const s = String(val).trim().toLowerCase();
  if (s === 'none' || s === 'false' || s === 'off' || s === 'disable') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : defaultValue;
}

function escapeWorkflowValue(str) {
  return String(str || '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function appendGitHubOutput(outputPath, outputs) {
  if (!outputPath) return;
  const lines = Object.entries(outputs).map(
    ([k, v]) => `${k}=${String(v ?? '').replace(/\r?\n/g, ' ')}`
  );
  fs.appendFileSync(outputPath, lines.join('\n') + '\n', 'utf8');
}

function appendStepSummary(summaryPath, markdown) {
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, markdown + '\n', 'utf8');
}

/**
 * Main GitHub Action runner. Exported for deterministic unit & integration testing.
 */
export async function runAction(env = process.env, deps = {}) {
  const log = deps.log || ((msg) => process.stdout.write(`${msg}\n`));
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const baseDir = deps.baseDir || env.GITHUB_WORKSPACE || process.cwd();

  const rawMode = getInput(env, 'mode', 'stack').toLowerCase();
  const mode = ['stack', 'ai-failover', 'both'].includes(rawMode) ? rawMode : 'stack';
  const vendorsRaw = getInput(env, 'vendors', '');
  const preferredLlm =
    getInput(env, 'preferred-llm', 'anthropic').toLowerCase() === 'openai' ? 'openai' : 'anthropic';
  const includeAiFailover = getInput(env, 'include-ai-failover', 'auto').toLowerCase();
  const probeUrl = getInput(env, 'probe-url', '');
  const probeMaxTtfbMs = parseOptionalNumber(getInput(env, 'probe-max-ttfb-ms', '1500'), 1500);
  const failOnDegraded = parseBoolInput(getInput(env, 'fail-on-degraded', 'false'), false);
  const failOnSeverity = getInput(env, 'fail-on-severity', 'minor').toLowerCase();
  const minStackScore = parseOptionalNumber(getInput(env, 'min-stack-score', 'none'), null);
  const apiKey = getInput(env, 'webin-api-key', env.WEBIN_API_KEY || '');
  const apiBaseUrl = getInput(env, 'api-base-url', DEFAULT_API_BASE_URL);
  const jsonFile = getInput(env, 'json-file', '');
  const webhookUrl = getInput(env, 'webhook-url', '');
  const repoSlug = String(env.GITHUB_REPOSITORY || '').trim();
  const clientId = repoSlug ? `github:${repoSlug}` : '';

  const vendors = mode === 'ai-failover' ? [] : parseVendorList(vendorsRaw);

  const client = new CloudStatusGatewayClient({
    apiKey,
    baseUrl: apiBaseUrl,
    clientId,
    fetchImpl,
    log,
  });

  // 1. Fetch live telemetry from Webin Studio #17 Cloud/AI/SaaS Outage Radar Edge Gateway
  let stackReports = [];
  let aiFailoverReport = null;

  if (mode === 'ai-failover') {
    aiFailoverReport = await client.fetchAiFailover(preferredLlm);
  } else if (mode === 'both') {
    stackReports = await client.fetchStackHealth(vendors);
    aiFailoverReport = await client.fetchAiFailover(preferredLlm);
  } else {
    // mode === 'stack'
    stackReports = await client.fetchStackHealth(vendors);
    const hasBothLlms = vendors.includes('openai') && vendors.includes('anthropic');
    if (includeAiFailover === 'true' && !hasBothLlms) {
      aiFailoverReport = await client.fetchAiFailover(preferredLlm);
    }
  }

  let probeReport = null;
  if (probeUrl) {
    probeReport = await client.probeEndpoint(probeUrl);
  }

  const gatewayMeta = client.getMeta();

  // 2. Evaluate health score, LLM failover recommendation, and deploy gate policy
  const evaluation = evaluateStackHealthGate({
    mode,
    preferredLlm,
    stackReports,
    aiFailoverReport: includeAiFailover === 'false' && mode === 'stack' ? null : aiFailoverReport,
    probeReport,
    policy: {
      failOnDegraded,
      failOnSeverity,
      minStackScore,
      probeMaxTtfbMs,
    },
  });

  if (includeAiFailover === 'false' && mode === 'stack') {
    evaluation.llmFailover = null;
  }

  // 3. Emit terminal report
  log(formatTerminalReport(evaluation, { gatewayMeta }));

  // 4. Optional machine-readable JSON report
  let jsonWritten = '';
  if (jsonFile) {
    const absJson = path.resolve(baseDir, jsonFile);
    fs.mkdirSync(path.dirname(absJson), { recursive: true });
    fs.writeFileSync(
      absJson,
      JSON.stringify({ evaluation, gatewayMeta }, null, 2) + '\n',
      'utf8'
    );
    jsonWritten = jsonFile;
    log(`Wrote JSON health report to ${jsonFile}`);
  }

  // 5. Emit concise GitHub Actions workflow annotations for degraded vendors
  for (const v of evaluation.degradedVendors.slice(0, 10)) {
    const isBlocking = evaluation.blockingVendors.some((b) => b.slug === v.slug);
    const level = isBlocking ? 'error' : 'warning';
    const incidentText = v.topIncident?.name ? ` — ${v.topIncident.name}` : ` — ${v.description}`;
    log(
      `::${level} title=${escapeWorkflowValue(`${v.name} (${v.statusVerdict})`)}::${escapeWorkflowValue(
        `${v.slug} reports ${v.activeIncidentCount} active incident(s), ${v.degradedComponentCount} degraded component(s)${incidentText}`
      )}`
    );
  }

  // 6. Write GitHub Actions outputs
  const outputs = {
    verdict: evaluation.verdict,
    'gate-passed': String(evaluation.gatePassed),
    'stack-score': String(evaluation.stackScore),
    'blast-radius': evaluation.blastRadiusTier,
    'recommended-llm': evaluation.llmFailover?.recommendedLlmProvider || '',
    'fallback-llm': evaluation.llmFailover?.fallbackLlmProvider || '',
    'routing-verdict': evaluation.llmFailover?.routingVerdict || '',
    'degraded-vendors': evaluation.degradedVendors.map((v) => v.slug).join(','),
    'active-incidents': String(evaluation.summary.totalActiveIncidents),
    'probe-verdict': evaluation.probe?.verdict || '',
    'probe-ttfb-ms': evaluation.probe ? String(evaluation.probe.ttfbMs) : '',
    'auth-mode': gatewayMeta.authMode,
    'trial-remaining':
      gatewayMeta.trialRemaining === null ? '' : String(gatewayMeta.trialRemaining),
  };
  appendGitHubOutput(env.GITHUB_OUTPUT, outputs);

  // 7. Write rich Markdown status table to $GITHUB_STEP_SUMMARY
  const markdown = formatMarkdownSummary(evaluation, { gatewayMeta });
  appendStepSummary(env.GITHUB_STEP_SUMMARY, markdown);

  // 7b. Optional Slack / Discord webhook alert on degraded / failover events (auth-gated)
  const runUrl =
    repoSlug && env.GITHUB_RUN_ID
      ? `${(env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '')}/${repoSlug}/actions/runs/${env.GITHUB_RUN_ID}`
      : '';
  const webhookResult = await dispatchStackWebhookAlert({
    webhookUrl,
    repo: repoSlug,
    evaluation,
    gatewayMeta,
    runUrl,
    fetchImpl,
    log,
  });

  // 8. Non-spammy Polar Pro upgrade notice ONLY when trialRemaining <= 5 or 402/429/preview fallback
  if (gatewayMeta.shouldShowUpgradePrompt) {
    log(
      `::notice title=Webin Studio Pro Upgrade::Add WEBIN_API_KEY secret from Webin Studio All-Access Pro ($19/mo, 118 APIs, instant Polar key): ${gatewayMeta.upgradeUrl}`
    );
  }

  if (evaluation.failed) {
    log(
      `::error::AI Stack Health Gate FAILED: ${escapeWorkflowValue(evaluation.breachReasons.join(' | '))}`
    );
  }

  return {
    gatewayMeta,
    evaluation,
    outputs,
    markdown,
    jsonWritten,
    webhookResult,
    failed: evaluation.failed,
  };
}

// Auto-execute when invoked directly by GitHub Actions node20 runtime
const isDirectExecution =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectExecution) {
  runAction()
    .then((res) => {
      if (res.failed) {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      process.stderr.write(
        `::error::AI Stack Health & LLM Failover Gate failed with unexpected error: ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = 1;
    });
}

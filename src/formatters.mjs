/**
 * Formatters for GitHub Actions Step Summary ($GITHUB_STEP_SUMMARY) and CLI terminal output.
 * Zero dependencies.
 */

import { POLAR_PRO_UPGRADE_URL } from './gateway-client.mjs';

const REPO_URL = 'https://github.com/webinstudio-plugins/ai-stack-health-gate-action';
const PLAYGROUND_URL =
  'https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html';
const BADGE_ORIGIN = 'https://webinstudio-cloud-status-api.thenthenthen.workers.dev';

function escMd(str) {
  return String(str ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

export function formatVendorStatusBadge(statusVerdict) {
  switch (String(statusVerdict || '').toUpperCase()) {
    case 'HEALTHY':
      return '🟢 HEALTHY';
    case 'MAINTENANCE':
      return '🔵 MAINTENANCE';
    case 'MINOR_OUTAGE':
      return '🟡 MINOR OUTAGE';
    case 'MAJOR_OUTAGE':
      return '🟠 MAJOR OUTAGE';
    case 'CRITICAL_OUTAGE':
      return '🔴 CRITICAL OUTAGE';
    default:
      return '⚪ UNREACHABLE';
  }
}

export function formatProbeBadge(verdict) {
  switch (String(verdict || '').toUpperCase()) {
    case 'UP':
      return '🟢 UP';
    case 'SLOW_DEGRADED':
      return '🟡 SLOW DEGRADED';
    case 'CLIENT_ERROR':
      return '🟠 CLIENT ERROR';
    default:
      return '🔴 DOWN';
  }
}

export function buildUpgradeCallout(gatewayMeta = {}) {
  const url = gatewayMeta.upgradeUrl || POLAR_PRO_UPGRADE_URL;
  const reasonLine = gatewayMeta.quotaExhausted
    ? `Free trial quota reached (HTTP ${gatewayMeta.quotaStatusCode || 429}) — this run gracefully used live edge preview fallback.`
    : gatewayMeta.authMode === 'preview-fallback'
      ? 'Running in edge preview fallback mode.'
      : `Free trial quota is running low (${gatewayMeta.trialRemaining ?? 0} call(s) remaining in the current 24h window).`;

  return [
    '> [!TIP]',
    `> **${reasonLine}**`,
    `> Add a \`WEBIN_API_KEY\` repository secret from **Webin Studio All-Access Pro ($19/mo, 118 APIs across 13 edge gateways, instant Polar key)** for unlimited 20-vendor deploy gates & synthetic probes: [Get Instant Polar API Key](${url})`,
  ].join('\n');
}

export function formatMarkdownSummary(evaluation, { gatewayMeta = {} } = {}) {
  const s = evaluation.summary;
  const p = evaluation.policy;

  let header;
  if (evaluation.failed) {
    header = `## 🚨 AI Stack Health & LLM Failover Gate — BLOCKED (${evaluation.verdict})`;
  } else if (evaluation.verdict === 'CRITICAL') {
    header = '## 🔴 AI Stack Health & LLM Failover Radar — CRITICAL (Advisory)';
  } else if (evaluation.verdict === 'DEGRADED') {
    header = '## 🟡 AI Stack Health & LLM Failover Radar — DEGRADED (Advisory)';
  } else {
    header = '## 🟢 AI Stack Health & LLM Failover Gate — ALL OPERATIONAL';
  }

  const authLabel =
    gatewayMeta.authMode === 'api-key'
      ? 'Pro Key (`WEBIN_API_KEY`)'
      : gatewayMeta.authMode === 'free-trial'
        ? `Auto-Trial (${gatewayMeta.trialRemaining ?? '?'} left)`
        : gatewayMeta.authMode === 'preview-fallback'
          ? 'Preview Fallback'
          : 'None';

  const recLlm = evaluation.llmFailover?.recommendedLlmProvider
    ? `\`${evaluation.llmFailover.recommendedLlmProvider}\``
    : '—';

  const blastIcon =
    evaluation.blastRadiusTier === 'GREEN'
      ? '🟢 GREEN'
      : evaluation.blastRadiusTier === 'AMBER'
        ? '🟡 AMBER'
        : '🔴 RED';

  const lines = [
    header,
    '',
    '| Verdict | Stack Score | Blast Radius | Healthy Vendors | Active Incidents | Recommended LLM | Auth Mode |',
    '| :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    `| **${evaluation.verdict}** | **${evaluation.stackScore}/100** | ${blastIcon} | **${s.healthyCount}/${s.totalChecked}** | **${s.totalActiveIncidents}** | ${recLlm} | ${authLabel} |`,
    '',
  ];

  // Gate Policy Summary
  const gateParts = [];
  if (p.failOnDegraded) {
    gateParts.push(`\`fail-on-degraded=true (severity>=${p.failOnSeverity})\``);
  } else {
    gateParts.push('`fail-on-degraded=false (advisory)`');
  }
  if (p.minStackScore !== null) {
    gateParts.push(`\`min-stack-score>=${p.minStackScore}\``);
  }
  lines.push(`**Gate Policy:** ${gateParts.join(' · ')} · **Mode:** \`${escMd(evaluation.mode)}\``, '');

  if (evaluation.failed && evaluation.breachReasons.length > 0) {
    lines.push(
      '> [!CAUTION]',
      '> **Deploy Gate Blocked:**',
      ...evaluation.breachReasons.map((r) => `> - ${escMd(r)}`),
      ''
    );
  }

  if (evaluation.llmFailover && evaluation.llmFailover.recommendedLlmProvider) {
    const lf = evaluation.llmFailover;
    const oai = lf.llmHealth?.openai?.statusVerdict || 'UNKNOWN';
    const ant = lf.llmHealth?.anthropic?.statusVerdict || 'UNKNOWN';
    const advice = lf.routingAdvice?.summary ? ` — ${escMd(lf.routingAdvice.summary)}` : '';
    lines.push(
      '### Automatic LLM Failover Recommendation',
      '',
      `- **Route Primary Traffic To:** \`${lf.recommendedLlmProvider}\` (Standby Fallback: \`${lf.fallbackLlmProvider}\`)`,
      `- **Routing Verdict:** \`${lf.routingVerdict || 'COMPUTED'}\`${advice}`,
      `- **Live LLM Status:** OpenAI ${formatVendorStatusBadge(oai)} · Anthropic ${formatVendorStatusBadge(ant)}`,
      ''
    );
  }

  if (gatewayMeta.shouldShowUpgradePrompt) {
    lines.push(buildUpgradeCallout(gatewayMeta), '');
  }

  if (evaluation.vendors.length > 0) {
    lines.push(
      '### Monitored Vendor Stack Status',
      '',
      '| Vendor | Category | Status | Active Incidents | Degraded Components | Latest Incident / Summary | Status Page |',
      '| :--- | :---: | :--- | :---: | :---: | :--- | :---: |'
    );

    for (const v of evaluation.vendors) {
      const detail = v.topIncident?.name
        ? `${escMd(v.topIncident.name)} (${escMd(v.topIncident.status || v.topIncident.impact || 'active')})`
        : escMd(v.description || 'All Systems Operational');
      const linkCell = v.statusPageUrl ? `[Live Status](${v.statusPageUrl})` : '—';
      lines.push(
        `| **${escMd(v.name)}** (\`${escMd(v.slug)}\`) | \`${escMd(v.category)}\` | ${formatVendorStatusBadge(v.statusVerdict)} | ${v.activeIncidentCount} | ${v.degradedComponentCount} | ${detail} | ${linkCell} |`
      );
    }
    lines.push('');
  }

  if (evaluation.probe) {
    const pr = evaluation.probe;
    lines.push(
      '### Synthetic Global Edge Endpoint Probe',
      '',
      '| Target URL | Verdict | HTTP Status | TTFB (ms) | Redirects | CDN Edge | TLS |',
      '| :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
      `| \`${escMd(pr.finalUrl || pr.inputUrl)}\` | ${formatProbeBadge(pr.verdict)} | \`${pr.httpStatus ?? 'ERR'}\` | **${pr.ttfbMs}ms** | ${pr.redirectHops} | ${escMd(pr.cdnEdgeDetected)} | ${pr.tlsHttps ? '✅ HTTPS' : '⚠️ HTTP'} |`,
      ''
    );
  }

  if (Array.isArray(gatewayMeta.warnings) && gatewayMeta.warnings.length > 0) {
    lines.push(
      '<details><summary>Gateway Notices</summary>',
      '',
      ...gatewayMeta.warnings.map((w) => `- ${escMd(w)}`),
      '',
      '</details>',
      ''
    );
  }

  const vendorSlugs = (evaluation.vendors || [])
    .map((v) => v?.slug)
    .filter(Boolean)
    .slice(0, 10);
  const stackBadgeUrl = `${BADGE_ORIGIN}/badge/stack.svg?vendors=${encodeURIComponent(
    vendorSlugs.length > 0 ? vendorSlugs.join(',') : 'openai,anthropic,cloudflare,stripe'
  )}`;
  const failoverBadgeUrl = `${BADGE_ORIGIN}/badge/ai-failover.svg`;

  lines.push(
    '---',
    `[![Stack Health](${stackBadgeUrl})](${PLAYGROUND_URL}) [![AI Failover](${failoverBadgeUrl})](${PLAYGROUND_URL}) · [Open Live Outage Radar →](${PLAYGROUND_URL}) · [Webin Studio All-Access](https://webinstudio-plugins.github.io/webin-studio-products/)`,
    '',
    `*Powered by [AI Stack Health & LLM Failover Gate Action](${REPO_URL}) · Live 20-vendor Statuspage v2 Radar & Synthetic Edge Probe via [Webin Studio Cloud Status Playground](${PLAYGROUND_URL})*`
  );

  return lines.join('\n');
}

export function formatTerminalReport(evaluation, { gatewayMeta = {} } = {}) {
  const s = evaluation.summary;
  const lines = [
    '========================================================================',
    `Webin Studio AI Stack Health & LLM Failover Gate — ${evaluation.verdict} (Gate: ${evaluation.gatePassed ? 'PASS' : 'FAIL'})`,
    '========================================================================',
    `Stack Score      : ${evaluation.stackScore}/100 (Blast Radius: ${evaluation.blastRadiusTier})`,
    `Vendors Checked  : ${s.totalChecked} | Healthy: ${s.healthyCount} | Degraded: ${s.degradedCount} | Active Incidents: ${s.totalActiveIncidents}`,
  ];

  if (evaluation.llmFailover?.recommendedLlmProvider) {
    lines.push(
      `Recommended LLM  : ${evaluation.llmFailover.recommendedLlmProvider} (fallback: ${evaluation.llmFailover.fallbackLlmProvider}, routing: ${evaluation.llmFailover.routingVerdict})`
    );
  }

  if (evaluation.probe) {
    lines.push(
      `Synthetic Probe  : ${evaluation.probe.verdict} | HTTP ${evaluation.probe.httpStatus ?? 'ERR'} | TTFB ${evaluation.probe.ttfbMs}ms | CDN ${evaluation.probe.cdnEdgeDetected} | ${evaluation.probe.finalUrl}`
    );
  }

  lines.push(
    `Auth Mode        : ${gatewayMeta.authMode || 'none'}${gatewayMeta.trialRemaining !== null && gatewayMeta.trialRemaining !== undefined ? ` (${gatewayMeta.trialRemaining} free trial calls remaining)` : ''}`,
    '------------------------------------------------------------------------'
  );

  for (const v of evaluation.vendors) {
    const tag = v.statusVerdict === 'HEALTHY' ? '[OK]  ' : '[WARN]';
    const inc = v.topIncident?.name ? ` | Incident: ${v.topIncident.name}` : '';
    lines.push(
      `${tag} ${v.slug.padEnd(13)} | ${v.statusVerdict.padEnd(15)} | incidents=${v.activeIncidentCount} | degraded_components=${v.degradedComponentCount}${inc}`
    );
  }

  if (evaluation.failed && evaluation.breachReasons.length > 0) {
    lines.push('------------------------------------------------------------------------');
    for (const reason of evaluation.breachReasons) {
      lines.push(`[GATE BLOCKED] ${reason}`);
    }
  }

  if (gatewayMeta.shouldShowUpgradePrompt) {
    lines.push(
      '------------------------------------------------------------------------',
      'UPGRADE: Add WEBIN_API_KEY secret from Webin Studio All-Access Pro ($19/mo, 118 APIs, instant Polar key):',
      `         ${gatewayMeta.upgradeUrl || POLAR_PRO_UPGRADE_URL}`
    );
  }

  lines.push('========================================================================');
  return lines.join('\n');
}

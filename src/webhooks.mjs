/**
 * Slack & Discord Webhook Alerting for AI Stack Health & LLM Failover Gate.
 * Paid-only pull feature: active with WEBIN_API_KEY ($19/mo All-Access Pro) or active trial key;
 * logs a concise non-failing notice when running on unauthenticated preview fallback.
 */

export const WEBHOOK_PREVIEW_GATE_NOTICE =
  'Slack/Discord webhook alerting requires WEBIN_API_KEY ($19/mo All-Access Pro) or active trial.';

const USER_AGENT =
  'webinstudio-ai-stack-health-gate-action/1.1.0 (+https://github.com/webinstudio-plugins/ai-stack-health-gate-action)';

export function detectWebhookProvider(webhookUrl) {
  try {
    const parsed = new URL(String(webhookUrl || '').trim());
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (
      (host === 'discord.com' ||
        host.endsWith('.discord.com') ||
        host === 'discordapp.com' ||
        host.endsWith('.discordapp.com')) &&
      pathname.includes('/api/webhooks/')
    ) {
      return 'discord';
    }
    if (host === 'hooks.slack.com' || host.endsWith('.slack.com')) {
      return 'slack';
    }
  } catch {
    // Fall through to default
  }
  return 'slack';
}

export function shouldTriggerStackWebhook(evaluation) {
  if (!evaluation) return false;
  const degradedList = Array.isArray(evaluation.degradedVendors) ? evaluation.degradedVendors : [];
  const failoverAlert = Boolean(
    evaluation.llmFailover &&
      evaluation.llmFailover.routingVerdict &&
      evaluation.llmFailover.routingVerdict !== 'ALL_PRIMARY_HEALTHY'
  );
  const probeAlert = Boolean(evaluation.probe && evaluation.probe.verdict && evaluation.probe.verdict !== 'UP');
  return Boolean(
    evaluation.verdict !== 'HEALTHY' ||
      degradedList.length > 0 ||
      evaluation.failed ||
      failoverAlert ||
      probeAlert
  );
}

export function isAuthenticatedForWebhooks(gatewayMeta) {
  const mode = String(gatewayMeta?.authMode || '').toLowerCase();
  return mode === 'api-key' || mode === 'free-trial';
}

function formatDegradedLine(v) {
  const incident = v.topIncident?.name ? ` — ${v.topIncident.name}` : v.description ? ` — ${v.description}` : '';
  return `• \`${v.slug}\` (${v.statusVerdict}, ${v.activeIncidentCount || 0} incident(s))${incident}`;
}

export function buildStackWebhookPayload(provider, { repo = 'unknown/repo', evaluation, runUrl = '' } = {}) {
  const safeRepo = String(repo || 'unknown/repo').trim() || 'unknown/repo';
  const verdict = evaluation?.verdict || 'DEGRADED';
  const stackScore = evaluation?.stackScore ?? 'n/a';
  const blastRadius = evaluation?.blastRadiusTier || 'AMBER';
  const llm = evaluation?.llmFailover;
  const llmSummary = llm
    ? `${llm.recommendedLlmProvider} (routing: ${llm.routingVerdict})`
    : 'n/a';

  const degraded = Array.isArray(evaluation?.degradedVendors) ? evaluation.degradedVendors : [];
  const findingLines = degraded.slice(0, 5).map(formatDegradedLine);
  if (degraded.length > 5) {
    findingLines.push(`• ...and ${degraded.length - 5} additional degraded vendor(s)`);
  }
  if (evaluation?.probe && evaluation.probe.verdict !== 'UP') {
    findingLines.push(
      `• Synthetic probe \`${evaluation.probe.inputUrl}\`: ${evaluation.probe.verdict} (${evaluation.probe.ttfbMs}ms)`
    );
  }
  if (findingLines.length === 0 && llm && llm.routingVerdict !== 'ALL_PRIMARY_HEALTHY') {
    findingLines.push(`• LLM failover routing alert: ${llm.routingVerdict} -> route to \`${llm.recommendedLlmProvider}\``);
  }
  const findingsText = findingLines.length > 0 ? findingLines.join('\n') : '• Stack health threshold triggered.';

  const headline = `[Webin Studio AI Stack Health] ${verdict} on ${safeRepo} — score ${stackScore}/100 (${blastRadius}), ${degraded.length} degraded vendor(s)${
    llm ? `, route LLM -> ${llm.recommendedLlmProvider}` : ''
  }`;

  if (provider === 'discord') {
    const color = verdict === 'CRITICAL' || blastRadius === 'RED' ? 0xdc2626 : 0xd97706;
    const fields = [
      { name: 'Repository', value: `\`${safeRepo}\``, inline: true },
      { name: 'Verdict', value: `\`${verdict}\` (${blastRadius})`, inline: true },
      { name: 'Stack Score', value: `${stackScore}/100`, inline: true },
      { name: 'LLM Routing', value: llmSummary, inline: true },
      { name: 'Findings Summary', value: findingsText.slice(0, 1024), inline: false },
    ];
    if (runUrl) {
      fields.push({ name: 'Workflow Run', value: runUrl, inline: false });
    }
    return {
      content: headline,
      embeds: [
        {
          title: `AI Stack Health & Failover Gate: ${verdict}`,
          color,
          description: `Stack score ${stackScore}/100 · Blast radius ${blastRadius} · ${degraded.length} degraded vendor(s)`,
          fields,
          footer: { text: 'Webin Studio AI Stack Health & LLM Failover Gate' },
          timestamp: new Date().toISOString(),
        },
      ],
    };
  }

  // Slack incoming webhook (Block Kit + text fallback)
  const blocks = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: `AI Stack Health & Failover Gate: ${verdict}`,
        emoji: true,
      },
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Repository:*\n\`${safeRepo}\`` },
        { type: 'mrkdwn', text: `*Verdict:*\n\`${verdict}\` (${blastRadius})` },
        { type: 'mrkdwn', text: `*Stack Score:*\n${stackScore}/100` },
        { type: 'mrkdwn', text: `*LLM Routing:*\n${llmSummary}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Findings Summary:*\n${findingsText.slice(0, 2800)}`,
      },
    },
  ];
  if (runUrl) {
    blocks.push({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `<${runUrl}|View GitHub Actions Run>` }],
    });
  }

  return {
    text: headline,
    blocks,
  };
}

export async function dispatchStackWebhookAlert({
  webhookUrl = '',
  repo = '',
  evaluation,
  gatewayMeta,
  runUrl = '',
  fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  const trimmedUrl = String(webhookUrl || '').trim();
  if (!trimmedUrl) {
    return { status: 'disabled' };
  }

  if (!shouldTriggerStackWebhook(evaluation)) {
    return { status: 'skipped_healthy' };
  }

  const provider = detectWebhookProvider(trimmedUrl);

  if (!isAuthenticatedForWebhooks(gatewayMeta)) {
    log(`::notice title=Webin Studio Webhook Alerting::${WEBHOOK_PREVIEW_GATE_NOTICE}`);
    return { status: 'gated_preview_fallback', provider, reason: 'unauthenticated_preview' };
  }

  if (!/^https:\/\//i.test(trimmedUrl)) {
    log('::warning::Skipped webhook-url alert: URL must use https://.');
    return { status: 'skipped_invalid_url', provider };
  }

  const payload = buildStackWebhookPayload(provider, { repo, evaluation, runUrl });
  try {
    const res = await fetchImpl(trimmedUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      log(`::warning::${provider} webhook delivery returned HTTP ${res.status} (non-fatal).`);
      return { status: 'error', provider, httpStatus: res.status };
    }
    log(`Sent ${provider} webhook alert for ${repo || 'repository'} (${evaluation.verdict}).`);
    return { status: 'sent', provider, httpStatus: res.status };
  } catch (err) {
    log(
      `::warning::${provider} webhook delivery failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`
    );
    return { status: 'error', provider, error: err instanceof Error ? err.message : String(err) };
  }
}

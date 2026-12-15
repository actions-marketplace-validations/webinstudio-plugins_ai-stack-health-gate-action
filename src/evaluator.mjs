/**
 * Deterministic AI Stack Health, LLM Failover & CI/CD Deploy Gate Evaluator.
 * Pure functions, zero dependencies.
 */

export const VERDICT_RANK = {
  UNREACHABLE: 5,
  CRITICAL_OUTAGE: 4,
  MAJOR_OUTAGE: 3,
  MINOR_OUTAGE: 2,
  MAINTENANCE: 1,
  HEALTHY: 0,
};

export const VERDICT_AVAILABILITY_SCORE = {
  HEALTHY: 100,
  MAINTENANCE: 90,
  MINOR_OUTAGE: 75,
  UNREACHABLE: 50,
  MAJOR_OUTAGE: 35,
  CRITICAL_OUTAGE: 0,
};

const SEVERITY_MIN_RANK = {
  minor: 2, // MINOR_OUTAGE, MAJOR_OUTAGE, CRITICAL_OUTAGE, UNREACHABLE
  major: 3, // MAJOR_OUTAGE, CRITICAL_OUTAGE, UNREACHABLE
  critical: 4, // CRITICAL_OUTAGE, UNREACHABLE
};

function compareLlmCards(a, b) {
  const rankA = VERDICT_RANK[a.statusVerdict] ?? 5;
  const rankB = VERDICT_RANK[b.statusVerdict] ?? 5;
  if (rankA !== rankB) return rankA - rankB;
  if ((a.activeIncidentCount || 0) !== (b.activeIncidentCount || 0)) {
    return (a.activeIncidentCount || 0) - (b.activeIncidentCount || 0);
  }
  return (a.degradedComponentCount || 0) - (b.degradedComponentCount || 0);
}

function deriveLlmFailoverFromCards(vendors, preferredLlm = 'anthropic') {
  const openai = vendors.find((v) => v.slug === 'openai');
  const anthropic = vendors.find((v) => v.slug === 'anthropic');
  if (!openai || !anthropic) return null;

  const pref = String(preferredLlm || 'anthropic').trim().toLowerCase() === 'openai' ? 'openai' : 'anthropic';
  const cmp = compareLlmCards(anthropic, openai);
  let recommendedLlmProvider;
  if (cmp < 0) {
    recommendedLlmProvider = 'anthropic';
  } else if (cmp > 0) {
    recommendedLlmProvider = 'openai';
  } else {
    recommendedLlmProvider = pref;
  }
  const fallbackLlmProvider = recommendedLlmProvider === 'anthropic' ? 'openai' : 'anthropic';

  const degraded = vendors.filter((v) => v.statusVerdict !== 'HEALTHY');
  const routingVerdict =
    degraded.length >= 2
      ? 'MULTI_VENDOR_DEGRADED'
      : degraded.length === 1
        ? 'FAILOVER_RECOMMENDED'
        : 'ALL_PRIMARY_HEALTHY';

  let summary;
  if (openai.statusVerdict !== 'HEALTHY' && anthropic.statusVerdict === 'HEALTHY') {
    summary = `Route primary LLM traffic to Anthropic (OpenAI reports ${openai.statusVerdict}: ${openai.description}).`;
  } else if (anthropic.statusVerdict !== 'HEALTHY' && openai.statusVerdict === 'HEALTHY') {
    summary = `Route primary LLM traffic to OpenAI (Anthropic reports ${anthropic.statusVerdict}: ${anthropic.description}).`;
  } else if (openai.statusVerdict !== 'HEALTHY' && anthropic.statusVerdict !== 'HEALTHY') {
    summary = `Both OpenAI (${openai.statusVerdict}) and Anthropic (${anthropic.statusVerdict}) show degradation; enable retries, shorter timeouts, and cached fallback.`;
  } else {
    summary = `Both OpenAI and Anthropic are HEALTHY; route primary traffic to ${recommendedLlmProvider} with ${fallbackLlmProvider} on standby.`;
  }

  return {
    recommendedLlmProvider,
    fallbackLlmProvider,
    routingVerdict,
    llmHealth: {
      openai: {
        statusVerdict: openai.statusVerdict,
        indicator: openai.indicator,
        activeIncidentCount: openai.activeIncidentCount || 0,
        degradedComponentCount: openai.degradedComponentCount || 0,
        description: openai.description || '',
      },
      anthropic: {
        statusVerdict: anthropic.statusVerdict,
        indicator: anthropic.indicator,
        activeIncidentCount: anthropic.activeIncidentCount || 0,
        degradedComponentCount: anthropic.degradedComponentCount || 0,
        description: anthropic.description || '',
      },
    },
    routingAdvice: {
      summary,
      actions: [summary],
      retryBackoffRecommended: degraded.length > 0,
    },
  };
}

/**
 * Evaluates merged stack-health reports, AI failover routing, and optional synthetic endpoint probe
 * against the configured CI/CD deploy gate policy.
 */
export function evaluateStackHealthGate({
  mode = 'stack',
  preferredLlm = 'anthropic',
  stackReports = [],
  aiFailoverReport = null,
  probeReport = null,
  policy = {},
} = {}) {
  const failOnDegraded = Boolean(policy.failOnDegraded);
  const rawSeverity = String(policy.failOnSeverity || 'minor').trim().toLowerCase();
  const failOnSeverity = Object.prototype.hasOwnProperty.call(SEVERITY_MIN_RANK, rawSeverity)
    ? rawSeverity
    : 'minor';
  const minStackScore =
    policy.minStackScore !== null &&
    policy.minStackScore !== undefined &&
    Number.isFinite(Number(policy.minStackScore))
      ? Math.max(0, Math.min(100, Number(policy.minStackScore)))
      : null;
  const probeMaxTtfbMs =
    policy.probeMaxTtfbMs !== null &&
    policy.probeMaxTtfbMs !== undefined &&
    Number.isFinite(Number(policy.probeMaxTtfbMs))
      ? Math.max(1, Number(policy.probeMaxTtfbMs))
      : null;

  // Merge unique vendor cards (stackReports first to respect user-requested vendor order, then aiFailoverReport)
  const vendorMap = new Map();
  const addCards = (cards) => {
    if (!Array.isArray(cards)) return;
    for (const c of cards) {
      if (!c || !c.slug) continue;
      if (!vendorMap.has(c.slug)) {
        vendorMap.set(c.slug, {
          slug: c.slug,
          name: c.name || c.slug,
          category: c.category || 'cloud',
          statusVerdict: c.statusVerdict || 'UNREACHABLE',
          indicator: c.indicator || 'none',
          description: c.description || '',
          activeIncidentCount: Number(c.activeIncidentCount || 0),
          degradedComponentCount: Number(c.degradedComponentCount || 0),
          scheduledMaintenanceCount: Number(c.scheduledMaintenanceCount || 0),
          topIncident: c.topIncident || null,
          statusPageUrl: c.statusPageUrl || '',
          reachable: c.reachable !== false,
          latencyMs: Number(c.latencyMs || 0),
        });
      }
    }
  };

  for (const r of stackReports) {
    addCards(r?.vendors);
  }
  if (aiFailoverReport?.vendors) {
    addCards(aiFailoverReport.vendors);
  }

  const vendors = [...vendorMap.values()];
  const totalChecked = vendors.length;

  let scoreSum = 0;
  let totalActiveIncidents = 0;
  let totalDegradedComponents = 0;
  let hasMajorOrCritical = false;

  const degradedVendors = [];
  for (const v of vendors) {
    scoreSum += VERDICT_AVAILABILITY_SCORE[v.statusVerdict] ?? 50;
    totalActiveIncidents += v.activeIncidentCount;
    totalDegradedComponents += v.degradedComponentCount;
    if (
      v.statusVerdict === 'CRITICAL_OUTAGE' ||
      v.statusVerdict === 'MAJOR_OUTAGE' ||
      v.statusVerdict === 'UNREACHABLE'
    ) {
      hasMajorOrCritical = true;
    }
    if (v.statusVerdict !== 'HEALTHY') {
      degradedVendors.push(v);
    }
  }

  // Use gateway's exact score if single stack report with no extra vendors merged; otherwise deterministic average
  const stackScore =
    stackReports.length === 1 &&
    !aiFailoverReport &&
    Number.isFinite(Number(stackReports[0]?.availabilityScore))
      ? Math.round(Number(stackReports[0].availabilityScore))
      : totalChecked > 0
        ? Math.round(scoreSum / totalChecked)
        : 100;

  // Evaluate synthetic endpoint probe if supplied
  let probe = null;
  if (probeReport) {
    const ttfbMs = Number(probeReport.ttfbMs ?? probeReport.totalLatencyMs ?? 0);
    let effectiveVerdict = probeReport.verdict || 'DOWN';
    let slowBreach = false;
    if (
      effectiveVerdict === 'UP' &&
      probeMaxTtfbMs !== null &&
      Number.isFinite(ttfbMs) &&
      ttfbMs > probeMaxTtfbMs
    ) {
      effectiveVerdict = 'SLOW_DEGRADED';
      slowBreach = true;
    }
    const probeHealthy = effectiveVerdict === 'UP';
    const probeCritical = effectiveVerdict === 'DOWN' || effectiveVerdict === 'CLIENT_ERROR';
    probe = {
      inputUrl: probeReport.inputUrl || '',
      finalUrl: probeReport.finalUrl || probeReport.inputUrl || '',
      reachable: Boolean(probeReport.reachable),
      httpStatus: probeReport.httpStatus ?? null,
      statusText: probeReport.statusText || null,
      ttfbMs,
      totalLatencyMs: Number(probeReport.totalLatencyMs ?? ttfbMs),
      redirectHops: Number(probeReport.redirectHops ?? 0),
      hasRedirectLoop: Boolean(probeReport.hasRedirectLoop),
      cdnEdgeDetected: probeReport.cdnEdgeDetected || 'Direct / Unknown',
      tlsHttps: Boolean(probeReport.tlsHttps),
      verdict: effectiveVerdict,
      slowBreach,
      healthy: probeHealthy,
      critical: probeCritical,
      error: probeReport.error || null,
      checkedAt: probeReport.checkedAt || null,
    };
  }

  let blastRadiusTier = 'GREEN';
  if (
    hasMajorOrCritical ||
    stackScore < 75 ||
    degradedVendors.length >= 3 ||
    probe?.critical
  ) {
    blastRadiusTier = 'RED';
  } else if (degradedVendors.length > 0 || stackScore < 95 || (probe && !probe.healthy)) {
    blastRadiusTier = 'AMBER';
  }

  let verdict = 'HEALTHY';
  if (blastRadiusTier === 'RED') {
    verdict = 'CRITICAL';
  } else if (blastRadiusTier === 'AMBER') {
    verdict = 'DEGRADED';
  }

  // LLM Failover synthesis (from aiFailoverReport or derived from live openai + anthropic cards)
  const llmFailover = aiFailoverReport
    ? {
        recommendedLlmProvider: aiFailoverReport.recommendedLlmProvider || '',
        fallbackLlmProvider: aiFailoverReport.fallbackLlmProvider || '',
        routingVerdict: aiFailoverReport.routingVerdict || '',
        llmHealth: aiFailoverReport.llmHealth || null,
        routingAdvice: aiFailoverReport.routingAdvice || null,
      }
    : deriveLlmFailoverFromCards(vendors, preferredLlm);

  // Deploy gate evaluation
  const minRank = SEVERITY_MIN_RANK[failOnSeverity];
  const blockingVendors = failOnDegraded
    ? degradedVendors.filter((v) => (VERDICT_RANK[v.statusVerdict] ?? 0) >= minRank)
    : [];

  const breachReasons = [];
  if (failOnDegraded && blockingVendors.length > 0) {
    breachReasons.push(
      `${blockingVendors.length} vendor(s) at or above ${failOnSeverity.toUpperCase()} severity (${blockingVendors.map((v) => `${v.slug}:${v.statusVerdict}`).join(', ')})`
    );
  }
  if (minStackScore !== null && stackScore < minStackScore) {
    breachReasons.push(`Stack score ${stackScore}/100 is below min-stack-score ${minStackScore}/100`);
  }
  if (failOnDegraded && probe && !probe.healthy) {
    breachReasons.push(
      `Synthetic probe ${probe.finalUrl} returned ${probe.verdict} (HTTP ${probe.httpStatus ?? 'ERR'}, TTFB ${probe.ttfbMs}ms)`
    );
  }

  const gatePassed = breachReasons.length === 0;
  const healthyCount = totalChecked - degradedVendors.length;

  return {
    mode,
    verdict,
    gatePassed,
    failed: !gatePassed,
    blastRadiusTier,
    stackScore,
    summary: {
      totalChecked,
      healthyCount,
      degradedCount: degradedVendors.length,
      blockingVendorCount: blockingVendors.length,
      totalActiveIncidents,
      totalDegradedComponents,
    },
    vendors,
    degradedVendors,
    blockingVendors,
    llmFailover,
    probe,
    breachReasons,
    policy: {
      failOnDegraded,
      failOnSeverity,
      minStackScore,
      probeMaxTtfbMs,
    },
    evaluatedAt:
      stackReports[0]?.fetchedAt || aiFailoverReport?.fetchedAt || probeReport?.checkedAt || new Date().toISOString(),
  };
}

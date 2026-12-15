# AI Stack Health & LLM Failover Gate Action

[![Self-Test CI](https://github.com/webinstudio-plugins/ai-stack-health-gate-action/actions/workflows/self-test.yml/badge.svg)](https://github.com/webinstudio-plugins/ai-stack-health-gate-action/actions/workflows/self-test.yml)
[![AI Failover](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/ai-failover.svg)](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html)
[![Stack Health](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/stack.svg?vendors=openai,anthropic,cloudflare,stripe)](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#zero-dependency-architecture)
[![Node 20](https://img.shields.io/badge/runtime-node20-green)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Don't ship blindly into an upstream OpenAI, Cloudflare, GitHub, or Stripe outage.** Add **4 lines** to your deploy or scheduled monitoring workflow to check real-time health across **20 tier-1 AI, Cloud & SaaS vendors**, receive a deterministic **OpenAI ↔ Anthropic automatic LLM failover recommendation**, optionally run an **SSRF-hardened global edge synthetic HTTPS probe**, and render an executive Markdown Status Table directly in `$GITHUB_STEP_SUMMARY` — in **`<1s` cold start** with **zero `node_modules`** and **zero signup**.

Powered by the live [Webin Studio Cloud, AI & SaaS Outage Radar Edge Gateway](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/) ([Try Live Browser Playground →](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html)).

<p align="center">
  <a href="https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html">
    <img src="https://raw.githubusercontent.com/webinstudio-plugins/ai-stack-health-gate-action/main/assets/cloud_status_demo_18s.gif" alt="Live Cloud &amp; AI Outage Radar demo — real-time OpenAI/Anthropic LLM failover routing, multi-vendor stack health scoring, and copyable Python/MCP snippets" width="800" />
  </a>
  <br />
  <sub><em>18-second live browser walkthrough: real-time AI Failover Verdict (OpenAI ↔ Anthropic), raw JSON output, 20-vendor stack health score, and zero-dependency Python snippet.</em></sub>
</p>

---

## Quick Start (4 Lines · Zero Config)

No API key required to start — automatically provisions a free 25-call / 24h trial key via `POST /v1/trial-key` (with automatic live preview fallback):

```yaml
- id: ai_stack
  uses: webinstudio-plugins/ai-stack-health-gate-action@v1
  with:
    vendors: openai,anthropic,cloudflare,github,stripe,vercel
```

Use the outputs immediately in downstream deploy, notification, or LLM routing steps:

```yaml
- name: Deploy with auto-selected healthy LLM provider
  run: |
    echo "Verdict:         ${{ steps.ai_stack.outputs.verdict }}"
    echo "Stack Score:     ${{ steps.ai_stack.outputs.stack-score }}/100"
    echo "Recommended LLM: ${{ steps.ai_stack.outputs.recommended-llm }}"
    echo "Degraded:        ${{ steps.ai_stack.outputs.degraded-vendors }}"
    echo "Active Incidents:${{ steps.ai_stack.outputs.active-incidents }}"
```

---

## Production Recipes

### 1. Pre-Deploy Outage Gate + Synthetic Health Probe

Block production deploys automatically if a critical dependency has a `major`+ outage, stack availability drops below `80/100`, or your staging/production health endpoint is slow/down:

```yaml
name: Pre-Deploy AI & Cloud Stack Gate

on:
  workflow_dispatch:
  push:
    branches: [main]

jobs:
  health-gate:
    runs-on: ubuntu-latest
    steps:
      - name: Verify AI/Cloud stack & production endpoint before deploy
        id: gate
        uses: webinstudio-plugins/ai-stack-health-gate-action@v1
        with:
          mode: stack
          vendors: openai,anthropic,cloudflare,github,stripe,vercel,supabase,sentry
          preferred-llm: openai
          probe-url: https://api.example.com/health
          probe-max-ttfb-ms: '1500'
          fail-on-degraded: 'true'
          fail-on-severity: major
          min-stack-score: '80'
          # Optional: add WEBIN_API_KEY secret for unlimited runs ($19/mo All-Access Pro, 118 APIs)
          webin-api-key: ${{ secrets.WEBIN_API_KEY }}
```

### 2. Scheduled AI Agent LLM Failover Monitor (`ai-failover` Mode)

Run every 15 minutes to monitor the core 6-vendor AI stack (`openai`, `anthropic`, `cloudflare`, `github`, `vercel`, `supabase`) and export `recommended-llm` (`anthropic` when OpenAI degrades, `openai` when Anthropic degrades):

```yaml
on:
  schedule:
    - cron: '*/15 * * * *'
  workflow_dispatch:

jobs:
  ai-failover-radar:
    runs-on: ubuntu-latest
    steps:
      - id: llm
        uses: webinstudio-plugins/ai-stack-health-gate-action@v1
        with:
          mode: ai-failover
          preferred-llm: openai
          json-file: ai-failover.json
          webin-api-key: ${{ secrets.WEBIN_API_KEY }}
```

---

## Supported 20 Official Tier-1 Vendors (`Statuspage v2`)

Pass any comma/newline-separated subset — or `vendors: all` to monitor all 20 automatically:

| Category | Vendor Slugs | Accepted Aliases |
| :--- | :--- | :--- |
| **AI / LLMs** | `openai`, `anthropic` | `chatgpt`, `gpt`, `claude` |
| **Cloud & Edge** | `cloudflare`, `vercel`, `netlify`, `digitalocean`, `render`, `hashicorp` | `cf`, `workers`, `do`, `hcp`, `terraform`, `vault` |
| **DevOps & Tools** | `github`, `sentry`, `npm`, `pypi`, `linear`, `atlassian`, `discord` | `gh`, `pip`, `jira`, `confluence`, `bitbucket` |
| **Payments & Comms** | `stripe`, `twilio` | `sendgrid` |
| **Databases & Data** | `supabase`, `mongodb`, `snowflake` | `supa`, `mongo`, `atlas` |

---

## Example `$GITHUB_STEP_SUMMARY` Output

| Verdict | Stack Score | Blast Radius | Healthy Vendors | Active Incidents | Recommended LLM | Auth Mode |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **DEGRADED** | **92/100** | 🟡 AMBER | **4/6** | **2** | `anthropic` | Auto-Trial (24 left) |

- **Route Primary Traffic To:** `anthropic` (Standby Fallback: `openai`)
- **Live LLM Status:** OpenAI 🟡 MINOR OUTAGE · Anthropic 🟢 HEALTHY

---

## Inputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `mode` | `'stack'` | `stack` (custom vendor list + auto LLM failover), `ai-failover` (6-vendor AI stack router), or `both` |
| `vendors` | `'openai,anthropic,cloudflare,github,stripe,vercel'` | Comma/newline-separated vendor slugs from the 20 supported vendors, or `'all'` |
| `preferred-llm` | `'anthropic'` | Preferred primary LLM (`anthropic` or `openai`) when both are equally healthy |
| `include-ai-failover` | `'auto'` | Compute/fetch LLM failover routing (`auto`, `true`, or `false`) |
| `probe-url` | `''` | Optional HTTPS URL to probe via SSRF-hardened global edge synthetic check |
| `probe-max-ttfb-ms` | `'1500'` | Max TTFB latency (ms) before probe is treated as `SLOW_DEGRADED` (`none` to disable) |
| `fail-on-degraded` | `'false'` | Fail the workflow step (`exit 1`) when monitored vendors or probe degrade |
| `fail-on-severity` | `'minor'` | Minimum vendor severity triggering failure when `fail-on-degraded: true` (`minor`, `major`, `critical`) |
| `min-stack-score` | `'none'` | Optional minimum stack score (`0`–`100`) required to pass the deploy gate |
| `webin-api-key` | `''` | Optional `WEBIN_API_KEY` secret for unlimited runs across all 118 Webin Studio APIs |
| `api-base-url` | `https://webinstudio-cloud-status-api.thenthenthen.workers.dev` | Webin Studio Edge Gateway base URL |
| `json-file` | `''` | Optional path to write full machine-readable JSON report |
| `webhook-url` | `''` | Optional Slack or Discord webhook URL for outage/failover alerts (active API key or trial) |

## Outputs

| Output | Example | Description |
| :--- | :--- | :--- |
| `verdict` | `HEALTHY` / `DEGRADED` / `CRITICAL` | Overall stack health verdict |
| `gate-passed` | `true` / `false` | Whether the configured deploy gate policy passed |
| `stack-score` | `92` | Overall stack availability score (`0`–`100`) |
| `blast-radius` | `GREEN` / `AMBER` / `RED` | Blast-radius severity tier |
| `recommended-llm` | `anthropic` | Deterministic primary LLM provider recommendation |
| `fallback-llm` | `openai` | Standby fallback LLM provider |
| `routing-verdict` | `MULTI_VENDOR_DEGRADED` | AI failover routing classification |
| `degraded-vendors` | `openai,cloudflare` | Comma-separated slugs of currently degraded vendors |
| `active-incidents` | `2` | Total active incident count across checked vendors |
| `probe-verdict` | `UP` / `SLOW_DEGRADED` / `DOWN` | Synthetic probe verdict (empty if `probe-url` omitted) |
| `probe-ttfb-ms` | `124` | Synthetic probe TTFB latency in ms |
| `auth-mode` | `free-trial` / `api-key` / `preview-fallback` | Active gateway authentication mode |
| `trial-remaining` | `24` | Remaining free-trial API calls in current 24h window |

---

## Live README SVG Status Badges (Zero Signup, 60s Edge Cache)

Embed live AI Failover, vendor status, and custom stack health badges directly in your `README.md` or internal ops portal:

| Live Badge | Endpoint |
| :--- | :--- |
| [![AI Failover](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/ai-failover.svg)](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html) | `https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/ai-failover.svg` |
| [![OpenAI Status](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/vendor/openai.svg)](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html) | `https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/vendor/openai.svg` |
| [![Anthropic Status](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/vendor/anthropic.svg)](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html) | `https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/vendor/anthropic.svg` |
| [![Stack Health](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/stack.svg?vendors=openai,anthropic,cloudflare,stripe)](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html) | `https://webinstudio-cloud-status-api.thenthenthen.workers.dev/badge/stack.svg?vendors=openai,anthropic,cloudflare,stripe` |

---

## Zero-Dependency Architecture

- **0 `node_modules`:** Runs purely on Node.js 20 built-ins (`node:fs`, `node:path`, native `fetch`).
- **`<1s` Cold Start:** Zero `npm ci` or build step on GitHub Actions runners.
- **No Telemetry Traps:** Only contacts the Webin Studio Cloud Status Edge Gateway; never exfiltrates repository files or environment secrets.

## Pricing & Unlimited CI/CD Access

- **Zero-Config Free Trial:** Auto-provisions a free **25-call / 24h trial key** (`POST /v1/trial-key`) out of the box with graceful `/v1/preview/status/*` fallback if exhausted.
- **Unlimited CI/CD (`$19/mo` All-Access Pro):** Add a single `WEBIN_API_KEY` secret via [Polar.sh ($19/mo All-Access Pro — instant API key for all 118 Webin Studio APIs across 13 edge gateways)](https://buy.polar.sh/polar_cl_97McTbxJFyqKeW2kDPBGeaOxA2OtVDEKLjIZ00KV52K).

---

Built by **Webin Studio** · [Interactive Outage Radar Playground](https://webinstudio-plugins.github.io/webin-studio-products/cloud-status-radar.html) · [Live OpenAPI Spec](https://webinstudio-cloud-status-api.thenthenthen.workers.dev/openapi.json) · MIT License

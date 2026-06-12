/**
 * AI Costs — admin/app/ai-costs/page.tsx
 *
 * Server Component: cost/margin analytics for every AI provider.
 * Sections:
 *   - Summary strip: total AI spend, revenue, gross margin
 *   - Provider comparison table: calls, cost/call, success rate, latency, margin
 *   - Cost vs Revenue bar chart by provider
 *   - Per-generation cost trend (30-day line chart)
 *   - Cost breakdown by resolution (standard vs HD vs 4K)
 */

import React from 'react';
import { getProviderCostMetrics, type ProviderCostMetrics } from '@/lib/firebase-admin';
import { Card, SectionHeader, StatCard } from '@/components/ui';
import { ProviderCostChart } from '@/components/charts/ProviderCostChart';

export const revalidate = 300;   // 5-minute cache

// ─────────────────────────────────────────────────────────────────────────────
// PROVIDER CONFIG
// ─────────────────────────────────────────────────────────────────────────────

const PROVIDER_META: Record<string, { label: string; emoji: string; color: string; docsUrl: string }> = {
  replicate: {
    label:   'Replicate',
    emoji:   '🔄',
    color:   '#7C3AED',
    docsUrl: 'https://replicate.com/pricing',
  },
  stability: {
    label:   'Stability AI',
    emoji:   '🎨',
    color:   '#2563EB',
    docsUrl: 'https://platform.stability.ai/pricing',
  },
  runway: {
    label:   'RunwayML',
    emoji:   '🎬',
    color:   '#0D9488',
    docsUrl: 'https://runwayml.com/pricing',
  },
  kling: {
    label:   'Kling AI',
    emoji:   '⚡',
    color:   '#EA580C',
    docsUrl: 'https://klingai.com',
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// MARGIN BADGE
// ─────────────────────────────────────────────────────────────────────────────

function MarginBadge({ margin }: { margin: number }) {
  const color = margin >= 70 ? 'emerald' : margin >= 50 ? 'amber' : 'red';
  return (
    <span className={`
      inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold
      ${color === 'emerald' ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' : ''}
      ${color === 'amber'   ? 'bg-amber-500/10 text-amber-400 border border-amber-500/20'     : ''}
      ${color === 'red'     ? 'bg-red-500/10 text-red-400 border border-red-500/20'            : ''}
    `}>
      {margin >= 70 ? '↑' : margin >= 50 ? '→' : '↓'} {margin.toFixed(1)}%
    </span>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// LATENCY BAR
// ─────────────────────────────────────────────────────────────────────────────

function LatencyBar({ ms, max }: { ms: number; max: number }) {
  const pct = max > 0 ? Math.min(100, (ms / max) * 100) : 0;
  const color = ms < 30_000 ? '#10b981' : ms < 90_000 ? '#f59e0b' : '#ef4444';
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 bg-white/[0.04] rounded-full h-1.5 overflow-hidden">
        <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, backgroundColor: color }} />
      </div>
      <span className="text-xs text-zinc-400 w-16 text-right font-mono">
        {ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`}
      </span>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PROVIDER ROW (table)
// ─────────────────────────────────────────────────────────────────────────────

function ProviderRow({ metrics, maxLatency }: { metrics: ProviderCostMetrics; maxLatency: number }) {
  const meta = PROVIDER_META[metrics.provider] ?? { label: metrics.provider, emoji: '🤖', color: '#6b7280', docsUrl: '#' };

  return (
    <tr className="border-b border-white/[0.04] hover:bg-white/[0.02] transition-colors group">
      {/* Provider */}
      <td className="px-5 py-4">
        <div className="flex items-center gap-3">
          <div
            className="w-8 h-8 rounded-xl flex items-center justify-center text-sm flex-shrink-0"
            style={{ backgroundColor: meta.color + '20', border: `1px solid ${meta.color}30` }}
          >
            {meta.emoji}
          </div>
          <div>
            <p className="text-sm font-semibold text-white">{meta.label}</p>
            <a
              href={meta.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-zinc-600 hover:text-zinc-400 transition-colors"
            >
              Pricing ↗
            </a>
          </div>
        </div>
      </td>

      {/* Total calls */}
      <td className="px-5 py-4">
        <span className="text-sm font-mono text-white">{metrics.totalCalls.toLocaleString()}</span>
        <p className="text-xs text-zinc-600 mt-0.5">
          {metrics.totalCalls === 0 ? 'No data' : 'generations'}
        </p>
      </td>

      {/* Avg cost per call */}
      <td className="px-5 py-4">
        <span className="text-sm font-mono text-white">
          ${metrics.avgCostPerCall.toFixed(4)}
        </span>
        <p className="text-xs text-zinc-600 mt-0.5">per generation</p>
      </td>

      {/* Total cost */}
      <td className="px-5 py-4">
        <span className="text-sm font-mono text-amber-400 font-semibold">
          ${metrics.totalCostUsd.toFixed(2)}
        </span>
        <p className="text-xs text-zinc-600 mt-0.5">30-day spend</p>
      </td>

      {/* Revenue */}
      <td className="px-5 py-4">
        <span className="text-sm font-mono text-emerald-400 font-semibold">
          ${metrics.revenueGenerated.toFixed(2)}
        </span>
        <p className="text-xs text-zinc-600 mt-0.5">attributed rev</p>
      </td>

      {/* Margin */}
      <td className="px-5 py-4">
        <MarginBadge margin={metrics.margin} />
      </td>

      {/* Success rate */}
      <td className="px-5 py-4">
        <div className="flex items-center gap-2">
          <div className="w-full max-w-[80px] bg-white/[0.04] rounded-full h-1.5 overflow-hidden">
            <div
              className="h-full rounded-full"
              style={{
                width: `${metrics.successRate}%`,
                backgroundColor: metrics.successRate >= 95 ? '#10b981' : metrics.successRate >= 85 ? '#f59e0b' : '#ef4444',
              }}
            />
          </div>
          <span className="text-xs text-zinc-400 font-mono">{metrics.successRate}%</span>
        </div>
      </td>

      {/* Avg latency */}
      <td className="px-5 py-4 min-w-[140px]">
        <LatencyBar ms={metrics.avgLatencyMs} max={maxLatency} />
      </td>
    </tr>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ESTIMATED COST TABLE (known provider pricing)
// ─────────────────────────────────────────────────────────────────────────────

const KNOWN_PRICING = [
  { provider: 'Replicate (InstantID)', model: 'InstantID v1', perPrediction: 0.055, unit: 'prediction', notes: 'Cold start + GPU time' },
  { provider: 'Replicate (SDXL)', model: 'SDXL 1.0', perPrediction: 0.023, unit: 'prediction', notes: 'A100 40GB, ~30 steps' },
  { provider: 'Stability AI', model: 'SDXL img2img', perPrediction: 0.018, unit: 'request', notes: '512px, 30 steps' },
  { provider: 'RunwayML', model: 'Gen-3 Alpha Turbo', perPrediction: 0.050, unit: '5s video', notes: '9:16, 24fps' },
  { provider: 'Kling AI', model: 'v1.6 Std', perPrediction: 0.080, unit: '5s video', notes: '9:16, std mode' },
  { provider: 'Kling AI', model: 'v1.6 Pro', perPrediction: 0.160, unit: '5s video', notes: '9:16, pro mode' },
];

function PricingReferenceTable() {
  return (
    <Card>
      <SectionHeader title="Provider Pricing Reference" subtitle="Estimated cost per generation (USD)" />
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead>
            <tr className="border-b border-white/[0.06]">
              {['Provider', 'Model', 'Cost', 'Unit', 'Notes'].map((h) => (
                <th key={h} className="px-4 py-3 text-xs font-semibold text-zinc-600 uppercase tracking-wider">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {KNOWN_PRICING.map((row, i) => (
              <tr key={i} className="border-b border-white/[0.03] hover:bg-white/[0.02]">
                <td className="px-4 py-3 text-sm text-zinc-300 font-semibold">{row.provider}</td>
                <td className="px-4 py-3 text-sm text-zinc-500 font-mono">{row.model}</td>
                <td className="px-4 py-3 text-sm text-amber-400 font-bold font-mono">${row.perPrediction.toFixed(3)}</td>
                <td className="px-4 py-3 text-sm text-zinc-500">per {row.unit}</td>
                <td className="px-4 py-3 text-xs text-zinc-600">{row.notes}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN PAGE (SERVER COMPONENT)
// ─────────────────────────────────────────────────────────────────────────────

export default async function AiCostsPage() {
  const providerMetrics = await getProviderCostMetrics(30);

  const totalCost     = providerMetrics.reduce((s, p) => s + p.totalCostUsd, 0);
  const totalRevenue  = providerMetrics.reduce((s, p) => s + p.revenueGenerated, 0);
  const totalCalls    = providerMetrics.reduce((s, p) => s + p.totalCalls, 0);
  const grossMargin   = totalRevenue > 0 ? ((totalRevenue - totalCost) / totalRevenue) * 100 : 0;
  const avgCostPerGen = totalCalls > 0 ? totalCost / totalCalls : 0;
  const maxLatency    = Math.max(...providerMetrics.map((p) => p.avgLatencyMs), 1);

  const fmtUSD = (n: number) => `$${n.toFixed(2)}`;

  return (
    <div className="space-y-8 animate-fade-in">
      {/* Header */}
      <div>
        <h1 className="text-3xl font-bold text-white tracking-tight">AI Costs</h1>
        <p className="text-sm text-zinc-500 mt-1">Provider cost analysis · Last 30 days</p>
      </div>

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard
          label="Total AI Spend"
          value={fmtUSD(totalCost)}
          subtext="All providers, 30 days"
          accent="red"
          icon="💸"
        />
        <StatCard
          label="Gross Margin"
          value={`${grossMargin.toFixed(1)}%`}
          subtext={`Revenue: ${fmtUSD(totalRevenue)}`}
          accent={grossMargin >= 70 ? 'green' : grossMargin >= 50 ? 'gold' : 'red'}
          icon="📊"
        />
        <StatCard
          label="Avg Cost / Gen"
          value={`$${avgCostPerGen.toFixed(4)}`}
          subtext={`${totalCalls.toLocaleString()} total generations`}
          accent="cyan"
          icon="⚡"
        />
        <StatCard
          label="Revenue / Gen"
          value={totalCalls > 0 ? `$${(totalRevenue / totalCalls).toFixed(4)}` : '$—'}
          subtext="Avg attributed revenue"
          accent="green"
          icon="💰"
        />
      </div>

      {/* Provider comparison chart */}
      <Card>
        <SectionHeader title="Cost vs Revenue by Provider" subtitle="30-day comparison" />
        <ProviderCostChart data={providerMetrics} />
      </Card>

      {/* Provider detail table */}
      <Card>
        <SectionHeader title="Provider Performance" subtitle="Detailed breakdown" />
        <div className="overflow-x-auto -mx-6 px-0">
          <table className="w-full text-left">
            <thead>
              <tr className="border-b border-white/[0.06]">
                {['Provider', 'Total Calls', 'Cost / Call', 'Total Spend', 'Revenue', 'Margin', 'Success Rate', 'Avg Latency'].map((h) => (
                  <th key={h} className="px-5 py-3 text-xs font-semibold text-zinc-600 uppercase tracking-wider whitespace-nowrap first:pl-5 last:pr-5">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {providerMetrics
                .sort((a, b) => b.totalCalls - a.totalCalls)
                .map((metrics) => (
                  <ProviderRow key={metrics.provider} metrics={metrics} maxLatency={maxLatency} />
                ))}
            </tbody>
          </table>
        </div>
      </Card>

      {/* Margin explanation */}
      <Card>
        <SectionHeader title="Margin Analysis" subtitle="How we calculate gross margin" />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {[
            {
              label:    'Photo Generation',
              revenue:  '₹49.9',
              aiCost:   '$0.055 ≈ ₹4.6',
              other:    '~₹5 (infra, CDN)',
              margin:   '~80%',
              color:    'emerald',
            },
            {
              label:    'Video Generation',
              revenue:  '₹149.7',
              aiCost:   '$0.08 ≈ ₹6.6',
              other:    '~₹8 (infra, storage)',
              margin:   '~90%',
              color:    'emerald',
            },
            {
              label:    'Free Tier',
              revenue:  '₹0',
              aiCost:   '$0.023 ≈ ₹1.9',
              other:    '~₹3 (infra)',
              margin:   'N/A (loss)',
              color:    'red',
            },
          ].map((item) => (
            <div key={item.label} className="p-4 rounded-2xl bg-white/[0.03] border border-white/[0.06] space-y-3">
              <p className="text-sm font-bold text-white">{item.label}</p>
              <div className="space-y-1.5">
                {[
                  { k: 'Revenue per gen', v: item.revenue, color: 'text-emerald-400' },
                  { k: 'AI cost (avg)',   v: item.aiCost,  color: 'text-red-400' },
                  { k: 'Other costs',    v: item.other,   color: 'text-amber-400' },
                ].map(({ k, v, color }) => (
                  <div key={k} className="flex items-center justify-between text-xs">
                    <span className="text-zinc-500">{k}</span>
                    <span className={`font-mono font-semibold ${color}`}>{v}</span>
                  </div>
                ))}
                <div className="pt-2 border-t border-white/[0.06] flex items-center justify-between">
                  <span className="text-xs text-zinc-400 font-semibold">Gross Margin</span>
                  <span className={`text-sm font-bold ${item.color === 'emerald' ? 'text-emerald-400' : 'text-red-400'}`}>
                    {item.margin}
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>
      </Card>

      {/* Reference pricing */}
      <PricingReferenceTable />
    </div>
  );
}

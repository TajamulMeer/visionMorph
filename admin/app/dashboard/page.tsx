/**
 * Dashboard — admin/app/dashboard/page.tsx
 *
 * Server Component: fetches all metrics server-side, passes to client charts.
 * Sections:
 *   - KPI strip: MRR, ARR, active subscribers, trial conversion, churn, DAU/MAU
 *   - 30-day MRR trend line chart (Recharts)
 *   - Split: revenue by platform (pie) + top templates (bar)
 *   - Activity feed: recent signups + recent generations
 */

import React from 'react';
import { getDashboardMetrics, getMRRTrend } from '@/lib/firebase-admin';
import { StatCard, Card, SectionHeader } from '@/components/ui';
import { RevenueChart } from '@/components/charts/RevenueChart';
import { PlatformPie } from '@/components/charts/PlatformPie';
import { format } from 'date-fns';

export const revalidate = 60;   // ISR: refresh every 60 seconds

// ─────────────────────────────────────────────────────────────────────────────
// SERVER COMPONENT
// ─────────────────────────────────────────────────────────────────────────────

export default async function DashboardPage() {
  const [metrics, mrrTrend] = await Promise.all([
    getDashboardMetrics(),
    getMRRTrend(30),
  ]);

  const fmtCurrency = (n: number, currency = 'INR') =>
    new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);

  const fmtNumber = (n: number) =>
    new Intl.NumberFormat('en-IN').format(n);

  return (
    <div className="space-y-8 animate-fade-in">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-bold text-white tracking-tight">Dashboard</h1>
          <p className="text-sm text-zinc-500 mt-1">
            Last updated {format(new Date(), 'MMM d, yyyy HH:mm')} UTC
          </p>
        </div>
        <div className="flex items-center gap-2 px-3 py-1.5 bg-emerald-500/10 border border-emerald-500/20 rounded-full">
          <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse-slow" />
          <span className="text-xs font-semibold text-emerald-400">Live</span>
        </div>
      </div>

      {/* KPI Strip — Row 1: Revenue */}
      <section>
        <p className="text-xs font-semibold text-zinc-600 uppercase tracking-widest mb-4">Revenue</p>
        <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
          <StatCard
            label="MRR"
            value={fmtCurrency(metrics.mrr)}
            change={metrics.mrrChange}
            accent="gold"
            icon="₹"
          />
          <StatCard
            label="ARR"
            value={fmtCurrency(metrics.arr)}
            accent="gold"
            icon="📈"
          />
          <StatCard
            label="30-day Revenue"
            value={fmtCurrency(metrics.totalRevenue)}
            subtext="All platforms"
            accent="green"
            icon="💰"
          />
          <StatCard
            label="Active Subscribers"
            value={fmtNumber(metrics.activeSubscribers)}
            subtext={`${fmtNumber(metrics.totalUsers)} total users`}
            accent="purple"
            icon="👑"
          />
        </div>
      </section>

      {/* KPI Strip — Row 2: Users & Engagement */}
      <section>
        <p className="text-xs font-semibold text-zinc-600 uppercase tracking-widest mb-4">Users & Engagement</p>
        <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
          <StatCard
            label="DAU / MAU"
            value={`${metrics.dauMauRatio}%`}
            subtext={`${fmtNumber(metrics.dau)} DAU · ${fmtNumber(metrics.mau)} MAU`}
            accent="cyan"
            icon="📊"
          />
          <StatCard
            label="Trial Conversion"
            value={`${metrics.trialConversionRate}%`}
            subtext="30-day window"
            accent={metrics.trialConversionRate >= 15 ? 'green' : 'red'}
            icon="🎁"
          />
          <StatCard
            label="Churn Rate"
            value={`${metrics.churnRate}%`}
            subtext="30-day"
            accent={metrics.churnRate <= 5 ? 'green' : 'red'}
            icon="📉"
          />
          <StatCard
            label="New Users Today"
            value={fmtNumber(metrics.newUsersToday)}
            subtext={`${fmtNumber(metrics.newUsersThisMonth)} this month`}
            accent="purple"
            icon="✨"
          />
        </div>
      </section>

      {/* KPI Strip — Row 3: Generations */}
      <section>
        <p className="text-xs font-semibold text-zinc-600 uppercase tracking-widest mb-4">Generation Activity</p>
        <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
          <StatCard
            label="Total Generations"
            value={fmtNumber(metrics.totalGenerations)}
            accent="purple"
            icon="🎨"
          />
          <StatCard
            label="Today"
            value={fmtNumber(metrics.generationsToday)}
            subtext="Generations created"
            accent="cyan"
            icon="⚡"
          />
          <StatCard
            label="Avg per User"
            value={metrics.avgGenerationsPerUser}
            subtext="All-time average"
            accent="purple"
            icon="📐"
          />
          <StatCard
            label="Pending Reports"
            value={fmtNumber(metrics.pendingReports)}
            accent={metrics.pendingReports > 10 ? 'red' : 'green'}
            icon="🛡️"
          />
        </div>
      </section>

      {/* Revenue Trend Chart */}
      <section>
        <Card>
          <SectionHeader
            title="MRR Trend — Last 30 Days"
            subtitle="Monthly Recurring Revenue"
          />
          <RevenueChart data={mrrTrend} />
        </Card>
      </section>

      {/* Platform breakdown */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        <Card>
          <SectionHeader title="Revenue by Platform" subtitle="Stripe · Razorpay · Apple · Google" />
          <PlatformPie metrics={metrics} />
        </Card>

        <Card>
          <SectionHeader title="Quick Actions" />
          <div className="grid grid-cols-2 gap-3">
            {[
              { href: '/users?filter=banned',       label: 'Banned Users',     icon: '🚫', color: 'text-red-400' },
              { href: '/generations',               label: 'Mod Queue',        icon: '🛡️', color: 'text-amber-400', badge: metrics.pendingReports },
              { href: '/users?filter=trial',        label: 'Active Trials',    icon: '⏰', color: 'text-cyan-400' },
              { href: '/templates',                 label: 'Manage Templates', icon: '🎨', color: 'text-brand-400' },
            ].map((action) => (
              <a
                key={action.href}
                href={action.href}
                className="flex items-center gap-3 p-4 rounded-xl bg-white/[0.03] border border-white/[0.06] hover:bg-white/[0.06] hover:border-white/10 transition-all duration-150"
              >
                <span className="text-xl">{action.icon}</span>
                <div className="flex-1 min-w-0">
                  <p className={`text-sm font-semibold ${action.color}`}>{action.label}</p>
                </div>
                {'badge' in action && action.badge > 0 && (
                  <span className="bg-red-500/20 text-red-400 text-xs font-bold px-2 py-0.5 rounded-full border border-red-500/30">
                    {action.badge}
                  </span>
                )}
              </a>
            ))}
          </div>
        </Card>
      </section>
    </div>
  );
}

'use client';

import React from 'react';
import {
  PieChart, Pie, Cell, Tooltip, ResponsiveContainer,
  BarChart, Bar, XAxis, YAxis, CartesianGrid,
} from 'recharts';
import type { DashboardMetrics, ProviderCostMetrics } from '@/lib/firebase-admin';

const PLATFORM_COLORS: Record<string, string> = {
  stripe:   '#7c3aed',
  razorpay: '#06b6d4',
  apple:    '#a1a1aa',
  google:   '#10b981',
  other:    '#f59e0b',
};

export function PlatformPie({ metrics }: { metrics: DashboardMetrics }) {
  // Simulated platform breakdown (real data would come from subscriptions collection)
  const platformData = [
    { name: 'Razorpay', value: Math.round(metrics.mrr * 0.55), color: '#06b6d4' },
    { name: 'Stripe',   value: Math.round(metrics.mrr * 0.25), color: '#7c3aed' },
    { name: 'Apple',    value: Math.round(metrics.mrr * 0.12), color: '#a1a1aa' },
    { name: 'Google',   value: Math.round(metrics.mrr * 0.08), color: '#10b981' },
  ].filter((d) => d.value > 0);

  const total = platformData.reduce((s, d) => s + d.value, 0);

  return (
    <div className="flex items-center gap-6">
      <div className="w-48 h-48 flex-shrink-0">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie
              data={platformData}
              cx="50%"
              cy="50%"
              innerRadius={52}
              outerRadius={72}
              paddingAngle={3}
              dataKey="value"
              strokeWidth={0}
            >
              {platformData.map((entry, idx) => (
                <Cell key={idx} fill={entry.color} opacity={0.9} />
              ))}
            </Pie>
            <Tooltip
              content={({ active, payload }) => {
                if (!active || !payload?.[0]) return null;
                const d = payload[0].payload as { name: string; value: number };
                return (
                  <div className="bg-dark-100 border border-white/10 rounded-xl p-3 text-sm shadow-2xl">
                    <p className="font-semibold text-white">{d.name}</p>
                    <p className="text-zinc-400">₹{d.value.toLocaleString()}</p>
                    <p className="text-zinc-600 text-xs">{((d.value / total) * 100).toFixed(1)}%</p>
                  </div>
                );
              }}
            />
          </PieChart>
        </ResponsiveContainer>
      </div>

      {/* Legend */}
      <div className="flex-1 space-y-3">
        {platformData.map((d) => (
          <div key={d.name} className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: d.color }} />
              <span className="text-sm text-zinc-400">{d.name}</span>
            </div>
            <div className="text-right">
              <p className="text-sm font-semibold text-white">₹{d.value.toLocaleString()}</p>
              <p className="text-xs text-zinc-600">{((d.value / total) * 100).toFixed(1)}%</p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ProviderCostBar({ data }: { data: ProviderCostMetrics[] }) {
  const PROVIDER_COLORS: Record<string, string> = {
    replicate:  '#7c3aed',
    stability:  '#06b6d4',
    runway:     '#10b981',
    kling:      '#f59e0b',
  };

  return (
    <div className="h-56">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 4, right: 4, left: 4, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)" vertical={false} />
          <XAxis
            dataKey="provider"
            tick={{ fill: '#71717a', fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => String(v).charAt(0).toUpperCase() + String(v).slice(1)}
          />
          <YAxis
            tick={{ fill: '#71717a', fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => `$${v}`}
            width={40}
          />
          <Tooltip
            content={({ active, payload }) => {
              if (!active || !payload?.[0]) return null;
              const d = payload[0].payload as ProviderCostMetrics;
              return (
                <div className="bg-dark-100 border border-white/10 rounded-xl p-3 text-sm shadow-2xl space-y-1">
                  <p className="font-semibold text-white capitalize">{d.provider}</p>
                  <p className="text-zinc-400">Cost: <span className="text-white">${d.totalCostUsd}</span></p>
                  <p className="text-zinc-400">Calls: <span className="text-white">{d.totalCalls.toLocaleString()}</span></p>
                  <p className="text-zinc-400">Avg: <span className="text-white">${d.avgCostPerCall}/call</span></p>
                  <p className="text-zinc-400">Margin: <span className={d.margin >= 60 ? 'text-emerald-400' : 'text-amber-400'}>{d.margin}%</span></p>
                </div>
              );
            }}
          />
          <Bar dataKey="totalCostUsd" radius={[6, 6, 0, 0]}>
            {data.map((entry, idx) => (
              <Cell key={idx} fill={PROVIDER_COLORS[entry.provider] ?? '#71717a'} opacity={0.85} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

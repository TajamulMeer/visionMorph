'use client';

/**
 * Provider Cost Chart — admin/components/charts/ProviderCostChart.tsx
 */

import React from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, Legend, Cell,
} from 'recharts';
import type { ProviderCostMetrics } from '@/lib/firebase-admin';

interface ProviderCostChartProps {
  data: ProviderCostMetrics[];
}

const COLORS: Record<string, string> = {
  replicate:  '#7c3aed',
  stability:  '#2563eb',
  runway:     '#0d9488',
  kling:      '#ea580c',
};

function CustomTooltip({ active, payload, label }: {
  active?: boolean;
  payload?: Array<{ name: string; value: number; color: string }>;
  label?: string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="bg-dark-100 border border-white/10 rounded-xl p-4 shadow-2xl text-sm min-w-[180px]">
      <p className="text-zinc-400 font-semibold capitalize mb-2">{label}</p>
      {payload.map((entry) => (
        <div key={entry.name} className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: entry.color }} />
            <span className="text-zinc-500 capitalize">{entry.name}</span>
          </div>
          <span className="text-white font-bold font-mono">${entry.value.toFixed(2)}</span>
        </div>
      ))}
      {payload.length === 2 && payload[0] && payload[1] && (
        <div className="mt-2 pt-2 border-t border-white/10 flex items-center justify-between">
          <span className="text-zinc-600 text-xs">Margin</span>
          <span className={`text-xs font-bold ${payload[1].value > payload[0].value ? 'text-emerald-400' : 'text-red-400'}`}>
            {payload[1].value > 0
              ? `${(((payload[1].value - payload[0].value) / payload[1].value) * 100).toFixed(1)}%`
              : 'N/A'}
          </span>
        </div>
      )}
    </div>
  );
}

export function ProviderCostChart({ data }: ProviderCostChartProps) {
  const chartData = data.map((p) => ({
    name:    p.provider,
    cost:    p.totalCostUsd,
    revenue: p.revenueGenerated,
  }));

  return (
    <div className="h-72">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={chartData} margin={{ top: 4, right: 4, left: 4, bottom: 0 }} barGap={4}>
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.04)" vertical={false} />
          <XAxis
            dataKey="name"
            tick={{ fill: '#71717a', fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => String(v).charAt(0).toUpperCase() + String(v).slice(1)}
          />
          <YAxis
            tick={{ fill: '#71717a', fontSize: 11 }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => `$${(v as number).toFixed(0)}`}
            width={44}
          />
          <Tooltip content={<CustomTooltip />} cursor={{ fill: 'rgba(255,255,255,0.03)' }} />
          <Legend wrapperStyle={{ paddingTop: '16px', fontSize: '12px', color: '#71717a' }} />
          <Bar dataKey="cost" name="AI Spend" radius={[6, 6, 0, 0]} maxBarSize={48}>
            {chartData.map((entry) => (
              <Cell key={entry.name} fill={(COLORS[entry.name] ?? '#6b7280') + '90'} />
            ))}
          </Bar>
          <Bar dataKey="revenue" name="Revenue" radius={[6, 6, 0, 0]} maxBarSize={48}>
            {chartData.map((entry) => (
              <Cell key={entry.name} fill={COLORS[entry.name] ?? '#6b7280'} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/**
 * Shared UI primitives — admin/components/ui/index.tsx
 */

import React from 'react';
import { clsx } from 'clsx';

// ─── Card ─────────────────────────────────────────────────────────────────────

interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  glass?: boolean;
}

export function Card({ className, glass, children, ...rest }: CardProps) {
  return (
    <div
      className={clsx(
        'rounded-2xl border border-white/[0.06] p-6',
        glass
          ? 'bg-white/[0.04] backdrop-blur-md'
          : 'bg-dark-100',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

// ─── Stat Card ────────────────────────────────────────────────────────────────

interface StatCardProps {
  label:   string;
  value:   string | number;
  subtext?: string;
  change?:  number;      // % change
  icon?:    React.ReactNode;
  accent?:  'purple' | 'gold' | 'green' | 'red' | 'cyan';
  loading?: boolean;
}

const accentColors = {
  purple: 'text-brand-400 bg-brand-600/10 border-brand-600/20',
  gold:   'text-gold      bg-amber-500/10  border-amber-500/20',
  green:  'text-success   bg-emerald-500/10 border-emerald-500/20',
  red:    'text-danger    bg-red-500/10    border-red-500/20',
  cyan:   'text-info      bg-cyan-500/10   border-cyan-500/20',
};

export function StatCard({ label, value, subtext, change, icon, accent = 'purple', loading }: StatCardProps) {
  const colors = accentColors[accent];
  return (
    <Card className="relative overflow-hidden group hover:border-white/10 transition-all duration-200">
      <div className="absolute inset-0 bg-gradient-to-br from-white/[0.01] to-transparent pointer-events-none" />
      <div className="flex items-start justify-between gap-4">
        <div className="flex-1 min-w-0">
          <p className="text-xs font-medium text-zinc-500 uppercase tracking-widest mb-1.5">{label}</p>
          {loading ? (
            <div className="h-8 w-24 rounded-lg bg-white/5 animate-pulse" />
          ) : (
            <p className="text-3xl font-bold text-white tracking-tight truncate">{value}</p>
          )}
          {subtext && <p className="text-sm text-zinc-500 mt-1">{subtext}</p>}
          {change !== undefined && (
            <div className={clsx(
              'inline-flex items-center gap-1 text-xs font-semibold mt-2 px-2 py-0.5 rounded-full',
              change >= 0 ? 'text-emerald-400 bg-emerald-500/10' : 'text-red-400 bg-red-500/10',
            )}>
              <span>{change >= 0 ? '↑' : '↓'}</span>
              <span>{Math.abs(change)}% vs last month</span>
            </div>
          )}
        </div>
        {icon && (
          <div className={clsx('flex-shrink-0 w-10 h-10 rounded-xl border flex items-center justify-center text-lg', colors)}>
            {icon}
          </div>
        )}
      </div>
    </Card>
  );
}

// ─── Badge ────────────────────────────────────────────────────────────────────

interface BadgeProps {
  children: React.ReactNode;
  variant?: 'default' | 'success' | 'warning' | 'danger' | 'info' | 'gold' | 'purple';
  dot?:     boolean;
}

const badgeVariants = {
  default: 'bg-zinc-800 text-zinc-300 border-zinc-700',
  success: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
  warning: 'bg-amber-500/10  text-amber-400  border-amber-500/20',
  danger:  'bg-red-500/10    text-red-400    border-red-500/20',
  info:    'bg-cyan-500/10   text-cyan-400   border-cyan-500/20',
  gold:    'bg-amber-500/10  text-amber-300  border-amber-500/30',
  purple:  'bg-brand-600/10  text-brand-300  border-brand-600/20',
};

const dotColors = {
  default: 'bg-zinc-400', success: 'bg-emerald-400', warning: 'bg-amber-400',
  danger: 'bg-red-400', info: 'bg-cyan-400', gold: 'bg-amber-300', purple: 'bg-brand-400',
};

export function Badge({ children, variant = 'default', dot }: BadgeProps) {
  return (
    <span className={clsx(
      'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold border',
      badgeVariants[variant],
    )}>
      {dot && <span className={clsx('w-1.5 h-1.5 rounded-full', dotColors[variant])} />}
      {children}
    </span>
  );
}

// ─── Button ───────────────────────────────────────────────────────────────────

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'gold';
  size?:    'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?:    React.ReactNode;
}

const buttonVariants = {
  primary:   'bg-brand-600 hover:bg-brand-500 text-white border-transparent shadow-glow-purple',
  secondary: 'bg-white/5 hover:bg-white/10 text-white border-white/10',
  danger:    'bg-red-600/20 hover:bg-red-600/30 text-red-400 border-red-500/30',
  ghost:     'bg-transparent hover:bg-white/5 text-zinc-400 border-transparent',
  gold:      'bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border-amber-500/20',
};

const buttonSizes = {
  sm: 'px-3 py-1.5 text-xs',
  md: 'px-4 py-2 text-sm',
  lg: 'px-6 py-3 text-base',
};

export function Button({
  variant = 'secondary', size = 'md', loading, icon, children, className, disabled, ...rest
}: ButtonProps) {
  return (
    <button
      className={clsx(
        'inline-flex items-center justify-center gap-2 rounded-xl font-semibold border transition-all duration-150',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        buttonVariants[variant],
        buttonSizes[size],
        className,
      )}
      disabled={disabled || loading}
      {...rest}
    >
      {loading ? <Spinner size="sm" /> : icon}
      {children}
    </button>
  );
}

// ─── Spinner ──────────────────────────────────────────────────────────────────

export function Spinner({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const sizes = { sm: 'w-3 h-3', md: 'w-5 h-5', lg: 'w-8 h-8' };
  return (
    <div className={clsx('animate-spin rounded-full border-2 border-white/20 border-t-brand-400', sizes[size])} />
  );
}

// ─── Input ────────────────────────────────────────────────────────────────────

interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  error?: string;
  icon?:  React.ReactNode;
}

export function Input({ label, error, icon, className, ...rest }: InputProps) {
  return (
    <div className="space-y-1.5">
      {label && <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">{label}</label>}
      <div className="relative">
        {icon && <span className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">{icon}</span>}
        <input
          className={clsx(
            'w-full bg-dark-100 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white',
            'placeholder:text-zinc-600 focus:outline-none focus:border-brand-500 focus:ring-1 focus:ring-brand-500/50',
            'transition-all duration-150',
            icon && 'pl-10',
            error && 'border-red-500/50',
            className,
          )}
          {...rest}
        />
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}

// ─── Select ───────────────────────────────────────────────────────────────────

interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  label?:   string;
  options:  { value: string; label: string }[];
}

export function Select({ label, options, className, ...rest }: SelectProps) {
  return (
    <div className="space-y-1.5">
      {label && <label className="block text-xs font-semibold text-zinc-400 uppercase tracking-wider">{label}</label>}
      <select
        className={clsx(
          'w-full bg-dark-100 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white',
          'focus:outline-none focus:border-brand-500 transition-all duration-150',
          '[&>option]:bg-dark-100',
          className,
        )}
        {...rest}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
    </div>
  );
}

// ─── Table ────────────────────────────────────────────────────────────────────

export function Table({ children }: { children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">{children}</table>
    </div>
  );
}

export function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <th className={clsx(
      'px-4 py-3 text-left text-xs font-semibold text-zinc-500 uppercase tracking-widest',
      'border-b border-white/5',
      className,
    )}>
      {children}
    </th>
  );
}

export function Td({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <td className={clsx('px-4 py-3.5 border-b border-white/[0.04] text-zinc-300', className)}>
      {children}
    </td>
  );
}

// ─── Section header ──────────────────────────────────────────────────────────

export function SectionHeader({ title, subtitle, action }: {
  title: string; subtitle?: string; action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between mb-6">
      <div>
        <h2 className="text-xl font-bold text-white tracking-tight">{title}</h2>
        {subtitle && <p className="text-sm text-zinc-500 mt-0.5">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

// ─── Empty state ──────────────────────────────────────────────────────────────

export function EmptyState({ icon, title, body }: { icon: string; title: string; body: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-3 text-center">
      <span className="text-5xl">{icon}</span>
      <h3 className="text-lg font-semibold text-zinc-300">{title}</h3>
      <p className="text-sm text-zinc-600 max-w-xs">{body}</p>
    </div>
  );
}

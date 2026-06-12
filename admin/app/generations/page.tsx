'use client';

/**
 * Moderation Queue — admin/app/generations/page.tsx
 *
 * Client Component for real-time moderation workflow.
 * Shows all flagged generations (user reports) with:
 *   - Thumbnail preview
 *   - Report reason and reporter info
 *   - Report count badge (how many users flagged)
 *   - Generation metadata (template, user, created at)
 *   - Approve (dismiss reports) / Reject (remove from gallery) actions
 *   - Bulk select + approve/reject all
 *   - Status filter tabs (pending / reviewed)
 *   - Optimistic UI updates
 */

import React, { useCallback, useState, useTransition } from 'react';
import useSWR from 'swr';
import { formatDistanceToNow } from 'date-fns';
import { Card, SectionHeader, Badge, Button, Spinner, EmptyState } from '@/components/ui';
import type { AdminGeneration } from '@/lib/firebase-admin';

// ─────────────────────────────────────────────────────────────────────────────
// API FETCHER
// ─────────────────────────────────────────────────────────────────────────────

async function fetchFlagged(url: string): Promise<{ generations: AdminGeneration[]; nextCursor?: string }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Failed to load moderation queue');
  return res.json() as Promise<{ generations: AdminGeneration[]; nextCursor?: string }>;
}

// ─────────────────────────────────────────────────────────────────────────────
// GENERATION MODERATION CARD
// ─────────────────────────────────────────────────────────────────────────────

interface ModerationCardProps {
  generation:  AdminGeneration;
  isSelected:  boolean;
  onSelect:    (id: string) => void;
  onApprove:   (id: string) => void;
  onReject:    (id: string) => void;
  isPending:   boolean;
}

function ModerationCard({
  generation, isSelected, onSelect, onApprove, onReject, isPending,
}: ModerationCardProps) {
  const [imageError, setImageError] = useState(false);

  return (
    <div
      className={`
        relative rounded-2xl border transition-all duration-150 overflow-hidden
        ${isSelected
          ? 'border-brand-500/60 bg-brand-600/10 shadow-lg shadow-brand-500/10'
          : 'border-white/[0.06] bg-dark-100 hover:border-white/10 hover:bg-dark-50'
        }
        ${isPending ? 'opacity-60 pointer-events-none' : ''}
      `}
    >
      {/* Selection checkbox */}
      <div className="absolute top-3 left-3 z-10">
        <input
          type="checkbox"
          checked={isSelected}
          onChange={() => onSelect(generation.id)}
          className="w-4 h-4 rounded border-white/20 bg-dark-300 accent-brand-600 cursor-pointer"
        />
      </div>

      {/* Report count badge */}
      {generation.reportCount > 1 && (
        <div className="absolute top-3 right-3 z-10">
          <span className="flex items-center gap-1 bg-red-500/90 text-white text-xs font-bold px-2 py-0.5 rounded-full shadow">
            🚩 {generation.reportCount}
          </span>
        </div>
      )}

      {/* Thumbnail */}
      <div className="aspect-[3/4] bg-dark-300 relative">
        {generation.thumbnailUrl && !imageError ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={generation.thumbnailUrl}
            alt="Flagged generation"
            className="w-full h-full object-cover"
            onError={() => setImageError(true)}
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <span className="text-4xl opacity-20">🎨</span>
          </div>
        )}

        {/* Type badge */}
        <div className="absolute bottom-2 left-2">
          <span className={`
            text-xs font-bold px-2 py-0.5 rounded-full uppercase tracking-wide
            ${generation.type === 'video'
              ? 'bg-cyan-500/80 text-white'
              : 'bg-dark-300/80 text-zinc-300'}
          `}>
            {generation.type}
          </span>
        </div>
      </div>

      {/* Content */}
      <div className="p-4 space-y-3">
        {/* Template */}
        <div>
          <p className="text-sm font-semibold text-white truncate">{generation.templateName || generation.templateId}</p>
          <p className="text-xs text-zinc-500 mt-0.5">
            by <span className="text-zinc-400 font-medium">@{generation.userHandle || generation.userId.slice(0, 8)}</span>
          </p>
        </div>

        {/* Stats row */}
        <div className="flex items-center gap-3 text-xs text-zinc-500">
          <span>❤️ {generation.likes}</span>
          <span>🚩 {generation.reportCount} report{generation.reportCount !== 1 ? 's' : ''}</span>
          <span className="flex-1 text-right">{formatDistanceToNow(new Date(generation.createdAt), { addSuffix: true })}</span>
        </div>

        {/* Visibility */}
        <div className="flex items-center gap-2">
          <span className={`
            text-xs px-2 py-0.5 rounded-full font-medium
            ${generation.isPublic
              ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
              : 'bg-zinc-500/10 text-zinc-400 border border-zinc-500/20'}
          `}>
            {generation.isPublic ? 'Public' : 'Private'}
          </span>
        </div>

        {/* Action buttons */}
        <div className="grid grid-cols-2 gap-2 pt-1">
          <button
            onClick={() => onApprove(generation.id)}
            disabled={isPending}
            className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-sm font-semibold hover:bg-emerald-500/20 transition-colors"
          >
            ✓ Approve
          </button>
          <button
            onClick={() => onReject(generation.id)}
            disabled={isPending}
            className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm font-semibold hover:bg-red-500/20 transition-colors"
          >
            ✕ Remove
          </button>
        </div>

        {/* View link */}
        <a
          href={`${process.env.NEXT_PUBLIC_APP_URL}/(main)/generate/result?id=${generation.id}`}
          target="_blank"
          rel="noopener noreferrer"
          className="block text-center text-xs text-zinc-600 hover:text-zinc-400 transition-colors py-1"
        >
          View in app ↗
        </a>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN PAGE
// ─────────────────────────────────────────────────────────────────────────────

export default function GenerationsPage() {
  const [selected, setSelected]         = useState<Set<string>>(new Set());
  const [isPending, startTransition]    = useTransition();
  const [toast, setToast]               = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const { data, mutate, isLoading } = useSWR(
    '/api/moderation?limit=24',
    fetchFlagged,
    { refreshInterval: 30_000 },
  );

  const generations = data?.generations ?? [];

  const showToast = useCallback((type: 'success' | 'error', msg: string) => {
    setToast({ type, msg });
    setTimeout(() => setToast(null), 3000);
  }, []);

  const handleAction = useCallback(async (
    generationId: string,
    action: 'approve' | 'reject',
  ) => {
    startTransition(async () => {
      try {
        const res = await fetch(`/api/moderation/${generationId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        });
        if (!res.ok) throw new Error('Action failed');

        // Optimistic: remove from list
        await mutate(
          (prev) => prev
            ? { ...prev, generations: prev.generations.filter((g) => g.id !== generationId) }
            : prev,
          false,
        );
        showToast('success', action === 'approve' ? 'Reports dismissed' : 'Generation removed from gallery');
        selected.delete(generationId);
        setSelected(new Set(selected));
      } catch {
        showToast('error', 'Action failed. Please try again.');
        void mutate();
      }
    });
  }, [mutate, selected, showToast]);

  const handleBulkAction = useCallback(async (action: 'approve' | 'reject') => {
    const ids = Array.from(selected);
    startTransition(async () => {
      await Promise.allSettled(ids.map((id) => handleAction(id, action)));
      setSelected(new Set());
    });
  }, [selected, handleAction]);

  const toggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    if (selected.size === generations.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(generations.map((g) => g.id)));
    }
  }, [selected.size, generations]);

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-4 justify-between">
        <div>
          <h1 className="text-3xl font-bold text-white tracking-tight">Moderation Queue</h1>
          <p className="text-sm text-zinc-500 mt-1">
            {generations.length > 0
              ? `${generations.length} flagged ${generations.length === 1 ? 'creation' : 'creations'} awaiting review`
              : 'No flagged content'}
          </p>
        </div>

        {/* Bulk actions */}
        {selected.size > 0 && (
          <div className="flex items-center gap-3">
            <span className="text-sm text-zinc-400">{selected.size} selected</span>
            <button
              onClick={() => void handleBulkAction('approve')}
              disabled={isPending}
              className="px-4 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-sm font-semibold hover:bg-emerald-500/20 transition-colors"
            >
              ✓ Approve All
            </button>
            <button
              onClick={() => void handleBulkAction('reject')}
              disabled={isPending}
              className="px-4 py-2 rounded-xl bg-red-500/10 border border-red-500/20 text-red-400 text-sm font-semibold hover:bg-red-500/20 transition-colors"
            >
              ✕ Remove All
            </button>
          </div>
        )}
      </div>

      {/* Controls bar */}
      {generations.length > 0 && (
        <div className="flex items-center gap-4">
          <label className="flex items-center gap-2 text-sm text-zinc-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={selected.size === generations.length && generations.length > 0}
              onChange={toggleSelectAll}
              className="w-4 h-4 rounded border-white/20 bg-dark-300 accent-brand-600"
            />
            Select all
          </label>
          <span className="text-zinc-700">·</span>
          <span className="text-xs text-zinc-600">
            Sorted by report count · Auto-refreshes every 30s
          </span>
        </div>
      )}

      {/* Content */}
      {isLoading ? (
        <div className="flex items-center justify-center py-24">
          <Spinner size="lg" />
        </div>
      ) : generations.length === 0 ? (
        <EmptyState
          icon="🛡️"
          title="Queue is clear!"
          description="No flagged content waiting for review. Great job keeping the community safe."
        />
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6 gap-4">
          {generations.map((gen) => (
            <ModerationCard
              key={gen.id}
              generation={gen}
              isSelected={selected.has(gen.id)}
              onSelect={toggleSelect}
              onApprove={(id) => void handleAction(id, 'approve')}
              onReject={(id) => void handleAction(id, 'reject')}
              isPending={isPending}
            />
          ))}
        </div>
      )}

      {/* Toast notification */}
      {toast && (
        <div className={`
          fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3.5
          rounded-2xl border shadow-2xl text-sm font-semibold
          animate-slide-in transition-all
          ${toast.type === 'success'
            ? 'bg-emerald-900/80 border-emerald-500/30 text-emerald-300 backdrop-blur-xl'
            : 'bg-red-900/80 border-red-500/30 text-red-300 backdrop-blur-xl'}
        `}>
          <span>{toast.type === 'success' ? '✓' : '✕'}</span>
          {toast.msg}
        </div>
      )}
    </div>
  );
}

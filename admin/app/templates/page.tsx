'use client';

/**
 * Templates — admin/app/templates/page.tsx
 *
 * Full CRUD interface for AI generation style templates.
 * Features:
 *   - Searchable grid view with category filter tabs
 *   - Enable / Disable toggle (live in production)
 *   - Inline sort order editing (drag-to-reorder UX via number input)
 *   - Edit modal: name, emoji, category, prompt, credit cost, provider
 *   - Create new template modal
 *   - Delete with confirmation
 *   - Usage stats: use count, success rate badges
 *   - Premium indicator
 */

import React, { useCallback, useState, useTransition } from 'react';
import useSWR from 'swr';
import { Card, SectionHeader, Badge, Button, Spinner, EmptyState, Input, Select } from '@/components/ui';
import type { AdminTemplate } from '@/lib/firebase-admin';

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────

const CATEGORIES = ['all', 'fantasy', 'anime', 'sci-fi', 'historical', 'professional', 'viral', 'romantic', 'horror', 'cinematic', 'art', 'general'];
const PROVIDERS   = ['replicate', 'stability', 'runway', 'kling'];

async function fetchTemplates(): Promise<AdminTemplate[]> {
  const res = await fetch('/api/templates');
  if (!res.ok) throw new Error('Failed to load templates');
  return res.json() as Promise<AdminTemplate[]>;
}

// ─────────────────────────────────────────────────────────────────────────────
// TEMPLATE CARD
// ─────────────────────────────────────────────────────────────────────────────

interface TemplateCardProps {
  template:   AdminTemplate;
  onEdit:     (t: AdminTemplate) => void;
  onToggle:   (id: string, enabled: boolean) => void;
  onDelete:   (id: string) => void;
  isPending:  boolean;
}

function TemplateCard({ template, onEdit, onToggle, onDelete, isPending }: TemplateCardProps) {
  const successColor = template.successRate >= 95 ? 'text-emerald-400' : template.successRate >= 85 ? 'text-amber-400' : 'text-red-400';

  return (
    <div className={`
      relative rounded-2xl border p-5 transition-all duration-150
      ${template.isEnabled
        ? 'border-white/[0.06] bg-dark-100 hover:border-white/10'
        : 'border-white/[0.04] bg-dark-300/50 opacity-60'}
    `}>
      {/* Header row */}
      <div className="flex items-start justify-between gap-3 mb-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="text-2xl flex-shrink-0">{template.emoji}</span>
          <div className="min-w-0">
            <p className="text-sm font-bold text-white truncate">{template.name}</p>
            <p className="text-xs text-zinc-500 capitalize">{template.category}</p>
          </div>
        </div>

        {/* Enable/disable toggle */}
        <button
          onClick={() => onToggle(template.id, !template.isEnabled)}
          disabled={isPending}
          className={`
            relative inline-flex h-5 w-9 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent
            transition-colors duration-200 focus:outline-none
            ${template.isEnabled ? 'bg-brand-600' : 'bg-zinc-700'}
          `}
          role="switch"
          aria-checked={template.isEnabled}
        >
          <span
            className={`
              inline-block h-4 w-4 rounded-full bg-white shadow transform transition-transform duration-200
              ${template.isEnabled ? 'translate-x-4' : 'translate-x-0'}
            `}
          />
        </button>
      </div>

      {/* Badges row */}
      <div className="flex flex-wrap items-center gap-1.5 mb-3">
        {template.isPremium && (
          <span className="text-xs px-2 py-0.5 rounded-full bg-gold/10 text-gold border border-gold/20 font-semibold">
            👑 Premium
          </span>
        )}
        <span className="text-xs px-2 py-0.5 rounded-full bg-white/5 text-zinc-400 border border-white/10 capitalize">
          {template.provider}
        </span>
        <span className="text-xs px-2 py-0.5 rounded-full bg-white/5 text-zinc-400 border border-white/10">
          ✦ {template.creditCost}
        </span>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-2 mb-4 py-3 border-y border-white/[0.04]">
        <div className="text-center">
          <p className="text-base font-bold text-white">{template.usageCount.toLocaleString()}</p>
          <p className="text-[10px] text-zinc-600 uppercase tracking-wide">Uses</p>
        </div>
        <div className="text-center">
          <p className={`text-base font-bold ${successColor}`}>{template.successRate}%</p>
          <p className="text-[10px] text-zinc-600 uppercase tracking-wide">Success</p>
        </div>
        <div className="text-center">
          <p className="text-base font-bold text-white">{template.sortOrder}</p>
          <p className="text-[10px] text-zinc-600 uppercase tracking-wide">Order</p>
        </div>
      </div>

      {/* Prompt preview */}
      <p className="text-xs text-zinc-600 line-clamp-2 mb-4 font-mono leading-relaxed">
        {template.prompt}
      </p>

      {/* Actions */}
      <div className="flex gap-2">
        <button
          onClick={() => onEdit(template)}
          className="flex-1 py-2 rounded-xl bg-white/[0.04] border border-white/[0.06] text-zinc-300 text-xs font-semibold hover:bg-white/[0.07] transition-colors"
        >
          ✏️ Edit
        </button>
        <button
          onClick={() => {
            if (confirm(`Delete "${template.name}"? This cannot be undone.`)) {
              onDelete(template.id);
            }
          }}
          className="py-2 px-3 rounded-xl bg-red-500/5 border border-red-500/20 text-red-500 text-xs hover:bg-red-500/10 transition-colors"
        >
          🗑
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// EDIT / CREATE MODAL
// ─────────────────────────────────────────────────────────────────────────────

const EMPTY_TEMPLATE: Partial<AdminTemplate> = {
  name: '', category: 'general', emoji: '✦', isPremium: false,
  isEnabled: true, creditCost: 10, sortOrder: 100, provider: 'replicate',
  prompt: '', negativePrompt: '', defaultCreativity: 7, defaultSimilarity: 8,
};

interface TemplateModalProps {
  template:    Partial<AdminTemplate> | null;
  isCreate:    boolean;
  onClose:     () => void;
  onSave:      (data: Partial<AdminTemplate>) => Promise<void>;
  isPending:   boolean;
}

function TemplateModal({ template, isCreate, onClose, onSave, isPending }: TemplateModalProps) {
  const [form, setForm] = useState<Partial<AdminTemplate>>(template ?? EMPTY_TEMPLATE);

  const update = (field: keyof AdminTemplate, value: unknown) =>
    setForm((prev) => ({ ...prev, [field]: value }));

  const labelClass = "block text-xs font-semibold text-zinc-500 uppercase tracking-wider mb-1.5";
  const inputClass = "w-full bg-dark-300 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-zinc-600 focus:outline-none focus:border-brand-500/50 transition-colors";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className="relative bg-dark-100 border border-white/10 rounded-3xl w-full max-w-2xl max-h-[90vh] overflow-y-auto shadow-2xl">
        {/* Header */}
        <div className="sticky top-0 bg-dark-100 border-b border-white/[0.06] px-6 py-5 flex items-center justify-between rounded-t-3xl">
          <h2 className="text-lg font-bold text-white">
            {isCreate ? '✦ New Template' : `Edit: ${form.name}`}
          </h2>
          <button onClick={onClose} className="text-zinc-500 hover:text-white w-8 h-8 flex items-center justify-center rounded-xl hover:bg-white/5 transition-colors">
            ✕
          </button>
        </div>

        <div className="p-6 space-y-5">
          {/* Row: Name + Emoji */}
          <div className="grid grid-cols-3 gap-4">
            <div className="col-span-2">
              <label className={labelClass}>Template Name</label>
              <input className={inputClass} value={form.name ?? ''} onChange={(e) => update('name', e.target.value)} placeholder="Dark Warrior" />
            </div>
            <div>
              <label className={labelClass}>Emoji</label>
              <input className={inputClass} value={form.emoji ?? '✦'} onChange={(e) => update('emoji', e.target.value)} placeholder="⚔️" />
            </div>
          </div>

          {/* Row: Category + Provider */}
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Category</label>
              <select className={inputClass} value={form.category ?? 'general'} onChange={(e) => update('category', e.target.value)}>
                {CATEGORIES.filter((c) => c !== 'all').map((c) => (
                  <option key={c} value={c} className="bg-dark-300">{c}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelClass}>AI Provider</label>
              <select className={inputClass} value={form.provider ?? 'replicate'} onChange={(e) => update('provider', e.target.value)}>
                {PROVIDERS.map((p) => (
                  <option key={p} value={p} className="bg-dark-300">{p}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Prompt */}
          <div>
            <label className={labelClass}>Positive Prompt</label>
            <textarea
              className={`${inputClass} resize-none font-mono text-xs leading-relaxed`}
              rows={4}
              value={form.prompt ?? ''}
              onChange={(e) => update('prompt', e.target.value)}
              placeholder="Transform subject into dark medieval warrior, dramatic lighting..."
            />
          </div>

          {/* Negative Prompt */}
          <div>
            <label className={labelClass}>Negative Prompt <span className="text-zinc-700 font-normal lowercase">(optional)</span></label>
            <textarea
              className={`${inputClass} resize-none font-mono text-xs leading-relaxed`}
              rows={2}
              value={form.negativePrompt ?? ''}
              onChange={(e) => update('negativePrompt', e.target.value)}
              placeholder="blurry, low quality, watermark..."
            />
          </div>

          {/* Row: Credit Cost + Sort Order */}
          <div className="grid grid-cols-4 gap-4">
            <div>
              <label className={labelClass}>Credits</label>
              <input type="number" className={inputClass} value={form.creditCost ?? 10} min={1} max={100} onChange={(e) => update('creditCost', parseInt(e.target.value))} />
            </div>
            <div>
              <label className={labelClass}>Sort Order</label>
              <input type="number" className={inputClass} value={form.sortOrder ?? 100} min={1} max={999} onChange={(e) => update('sortOrder', parseInt(e.target.value))} />
            </div>
            <div>
              <label className={labelClass}>Creativity</label>
              <input type="number" className={inputClass} value={form.defaultCreativity ?? 7} min={1} max={10} onChange={(e) => update('defaultCreativity', parseInt(e.target.value))} />
            </div>
            <div>
              <label className={labelClass}>Similarity</label>
              <input type="number" className={inputClass} value={form.defaultSimilarity ?? 8} min={1} max={10} onChange={(e) => update('defaultSimilarity', parseInt(e.target.value))} />
            </div>
          </div>

          {/* Toggles */}
          <div className="flex items-center gap-6">
            {[
              { field: 'isPremium',  label: '👑 Premium only' },
              { field: 'isEnabled',  label: '✓ Enabled in app' },
            ].map(({ field, label }) => (
              <label key={field} className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(form[field as keyof AdminTemplate])}
                  onChange={(e) => update(field as keyof AdminTemplate, e.target.checked)}
                  className="w-4 h-4 rounded border-white/20 accent-brand-600"
                />
                <span className="text-sm text-zinc-400">{label}</span>
              </label>
            ))}
          </div>
        </div>

        {/* Footer */}
        <div className="sticky bottom-0 bg-dark-100 border-t border-white/[0.06] px-6 py-4 flex gap-3 justify-end rounded-b-3xl">
          <button onClick={onClose} className="px-5 py-2.5 rounded-xl border border-white/10 text-zinc-400 text-sm font-semibold hover:border-white/20 hover:text-white transition-colors">
            Cancel
          </button>
          <button
            onClick={() => void onSave(form)}
            disabled={isPending || !form.name?.trim() || !form.prompt?.trim()}
            className="px-6 py-2.5 rounded-xl bg-brand-600 text-white text-sm font-bold hover:bg-brand-700 disabled:opacity-40 transition-colors"
          >
            {isPending ? 'Saving...' : isCreate ? 'Create Template' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN PAGE
// ─────────────────────────────────────────────────────────────────────────────

export default function TemplatesPage() {
  const [activeCategory, setActiveCategory] = useState('all');
  const [search, setSearch]                 = useState('');
  const [editTemplate, setEditTemplate]     = useState<AdminTemplate | null>(null);
  const [isCreating, setIsCreating]         = useState(false);
  const [isPending, startTransition]        = useTransition();
  const [toast, setToast]                   = useState<string | null>(null);

  const { data: templates = [], mutate, isLoading } = useSWR<AdminTemplate[]>('/api/templates', fetchTemplates);

  const showToast = useCallback((msg: string) => {
    setToast(msg); setTimeout(() => setToast(null), 3000);
  }, []);

  const filtered = templates
    .filter((t) => activeCategory === 'all' || t.category === activeCategory)
    .filter((t) => !search || t.name.toLowerCase().includes(search.toLowerCase()) || t.category.toLowerCase().includes(search.toLowerCase()));

  const handleToggle = useCallback((id: string, enabled: boolean) => {
    startTransition(async () => {
      await fetch(`/api/templates/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isEnabled: enabled }),
      });
      await mutate();
      showToast(enabled ? 'Template enabled' : 'Template disabled');
    });
  }, [mutate, showToast]);

  const handleDelete = useCallback((id: string) => {
    startTransition(async () => {
      await fetch(`/api/templates/${id}`, { method: 'DELETE' });
      await mutate();
      showToast('Template deleted');
    });
  }, [mutate, showToast]);

  const handleSave = useCallback(async (form: Partial<AdminTemplate>) => {
    startTransition(async () => {
      if (isCreating) {
        await fetch('/api/templates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(form),
        });
        showToast('Template created');
      } else if (editTemplate) {
        await fetch(`/api/templates/${editTemplate.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(form),
        });
        showToast('Template updated');
      }
      setEditTemplate(null);
      setIsCreating(false);
      await mutate();
    });
  }, [isCreating, editTemplate, mutate, showToast]);

  const enabledCount  = templates.filter((t) => t.isEnabled).length;
  const premiumCount  = templates.filter((t) => t.isPremium).length;

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-start gap-4 justify-between">
        <div>
          <h1 className="text-3xl font-bold text-white tracking-tight">Templates</h1>
          <p className="text-sm text-zinc-500 mt-1">
            {enabledCount} active · {premiumCount} premium · {templates.length} total
          </p>
        </div>
        <button
          onClick={() => setIsCreating(true)}
          className="flex items-center gap-2 px-5 py-2.5 bg-brand-600 hover:bg-brand-700 text-white text-sm font-bold rounded-xl transition-colors"
        >
          + New Template
        </button>
      </div>

      {/* Search + Category filter */}
      <div className="space-y-3">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search templates..."
          className="w-full max-w-sm bg-dark-100 border border-white/10 rounded-xl px-4 py-2.5 text-sm text-white placeholder-zinc-600 focus:outline-none focus:border-brand-500/50"
        />
        <div className="flex flex-wrap gap-2">
          {CATEGORIES.map((cat) => {
            const count = cat === 'all' ? templates.length : templates.filter((t) => t.category === cat).length;
            return (
              <button
                key={cat}
                onClick={() => setActiveCategory(cat)}
                className={`
                  px-3 py-1.5 rounded-full text-xs font-semibold transition-all capitalize
                  ${activeCategory === cat
                    ? 'bg-brand-600 text-white border-transparent'
                    : 'bg-white/[0.04] text-zinc-500 border border-white/[0.06] hover:text-zinc-300'}
                `}
              >
                {cat} {count > 0 && <span className="opacity-60">({count})</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* Grid */}
      {isLoading ? (
        <div className="flex items-center justify-center py-24"><Spinner size="lg" /></div>
      ) : filtered.length === 0 ? (
        <EmptyState icon="🎨" title="No templates found" description="Try adjusting your search or category filter." />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-4">
          {filtered.map((template) => (
            <TemplateCard
              key={template.id}
              template={template}
              onEdit={setEditTemplate}
              onToggle={handleToggle}
              onDelete={handleDelete}
              isPending={isPending}
            />
          ))}
        </div>
      )}

      {/* Edit / Create modal */}
      {(editTemplate || isCreating) && (
        <TemplateModal
          template={editTemplate ?? EMPTY_TEMPLATE}
          isCreate={isCreating}
          onClose={() => { setEditTemplate(null); setIsCreating(false); }}
          onSave={handleSave}
          isPending={isPending}
        />
      )}

      {/* Toast */}
      {toast && (
        <div className="fixed bottom-6 right-6 z-50 bg-dark-100 border border-brand-500/30 text-brand-300 px-5 py-3.5 rounded-2xl text-sm font-semibold shadow-2xl animate-slide-in backdrop-blur-xl">
          ✓ {toast}
        </div>
      )}
    </div>
  );
}

'use client';

/**
 * Users Client — admin/app/users/UsersClient.tsx
 */

import React, { useState, useCallback, useTransition } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { format, parseISO } from 'date-fns';
import { clsx } from 'clsx';
import {
  Card, Badge, Button, Input, Select, Table, Th, Td,
  SectionHeader, EmptyState, Spinner,
} from '@/components/ui';
import type { AdminUser } from '@/lib/firebase-admin';

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

function planBadge(plan: string) {
  const variants: Record<string, 'gold' | 'purple' | 'cyan' | 'default'> = {
    yearly: 'gold', monthly: 'purple', weekly: 'cyan', free: 'default',
  };
  const labels: Record<string, string> = {
    yearly: '👑 Yearly', monthly: '⭐ Monthly', weekly: '💎 Weekly', free: 'Free',
  };
  return <Badge variant={variants[plan] ?? 'default'}>{labels[plan] ?? plan}</Badge>;
}

function statusBadge(status: string, isBanned: boolean) {
  if (isBanned) return <Badge variant="danger" dot>Banned</Badge>;
  const variants: Record<string, 'success' | 'warning' | 'danger' | 'info' | 'default'> = {
    active: 'success', trial: 'info', cancelled: 'warning', expired: 'default', paused: 'warning',
  };
  return <Badge variant={variants[status] ?? 'default'} dot>{status}</Badge>;
}

// ─────────────────────────────────────────────────────────────────────────────
// MODALS
// ─────────────────────────────────────────────────────────────────────────────

function BanModal({ user, onClose, onSubmit, isPending }: {
  user: AdminUser;
  onClose: () => void;
  onSubmit: (reason: string) => void;
  isPending: boolean;
}) {
  const [reason, setReason] = useState('');
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
      <div className="bg-dark-100 border border-white/10 rounded-2xl p-6 w-full max-w-md shadow-2xl animate-slide-in">
        <h3 className="text-lg font-bold text-white mb-1">Ban User</h3>
        <p className="text-sm text-zinc-500 mb-4">
          {user.displayName ?? user.email ?? user.uid} · @{user.handle}
        </p>
        <Input
          label="Reason"
          placeholder="Reason for ban (required)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <div className="flex gap-3 mt-6">
          <Button variant="ghost" onClick={onClose} className="flex-1">Cancel</Button>
          <Button
            variant="danger"
            onClick={() => onSubmit(reason)}
            loading={isPending}
            disabled={!reason.trim()}
            className="flex-1"
          >
            Ban User
          </Button>
        </div>
      </div>
    </div>
  );
}

function GrantCreditsModal({ user, onClose, onSubmit, isPending }: {
  user: AdminUser;
  onClose: () => void;
  onSubmit: (amount: number, reason: string) => void;
  isPending: boolean;
}) {
  const [amount, setAmount] = useState('50');
  const [reason, setReason] = useState('');

  const presets = [10, 50, 100, 500];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
      <div className="bg-dark-100 border border-white/10 rounded-2xl p-6 w-full max-w-md shadow-2xl animate-slide-in">
        <h3 className="text-lg font-bold text-white mb-1">Grant Credits</h3>
        <p className="text-sm text-zinc-500 mb-4">
          Current balance: {user.credits === -1 ? '∞ Unlimited' : `${user.credits} credits`}
        </p>

        <div className="flex gap-2 mb-4">
          {presets.map((p) => (
            <button
              key={p}
              onClick={() => setAmount(String(p))}
              className={clsx(
                'flex-1 py-1.5 rounded-lg text-sm font-semibold border transition-all',
                amount === String(p)
                  ? 'bg-brand-600/20 border-brand-500 text-brand-300'
                  : 'bg-white/5 border-white/10 text-zinc-400 hover:border-white/20',
              )}
            >
              +{p}
            </button>
          ))}
        </div>

        <Input
          label="Amount"
          type="number"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="mb-3"
        />
        <Input
          label="Reason"
          placeholder="Reason for granting credits"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />

        <div className="flex gap-3 mt-6">
          <Button variant="ghost" onClick={onClose} className="flex-1">Cancel</Button>
          <Button
            variant="primary"
            onClick={() => onSubmit(parseInt(amount), reason)}
            loading={isPending}
            disabled={!amount || !reason.trim() || parseInt(amount) <= 0}
            className="flex-1"
          >
            Grant {amount} Credits
          </Button>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN COMPONENT
// ─────────────────────────────────────────────────────────────────────────────

interface UsersClientProps {
  users:      AdminUser[];
  nextCursor?: string;
  total:      number;
}

export function UsersClient({ users, nextCursor, total }: UsersClientProps) {
  const router     = useRouter();
  const params     = useSearchParams();
  const [isPending, startTransition] = useTransition();

  const [search,     setSearch]     = useState(params.get('search') ?? '');
  const [planFilter, setPlanFilter] = useState(params.get('plan') ?? 'all');
  const [statusFilter, setStatusFilter] = useState(params.get('status') ?? 'all');
  const [selectedUser, setSelectedUser] = useState<AdminUser | null>(null);
  const [modal,        setModal]        = useState<'ban' | 'credits' | null>(null);
  const [actionMsg,    setActionMsg]    = useState<string | null>(null);

  const applyFilters = useCallback(() => {
    const sp = new URLSearchParams();
    if (search)           sp.set('search', search);
    if (planFilter !== 'all')   sp.set('plan',   planFilter);
    if (statusFilter !== 'all') sp.set('status', statusFilter);
    router.push(`/users?${sp.toString()}`);
  }, [search, planFilter, statusFilter, router]);

  const handleBan = async (reason: string) => {
    if (!selectedUser) return;
    startTransition(async () => {
      try {
        await fetch(`/api/users/${selectedUser.uid}/ban`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason }),
        });
        setActionMsg(`${selectedUser.displayName ?? selectedUser.uid} has been banned.`);
        setModal(null);
        router.refresh();
      } catch {
        setActionMsg('Action failed. Please try again.');
      }
    });
  };

  const handleGrantCredits = async (amount: number, reason: string) => {
    if (!selectedUser) return;
    startTransition(async () => {
      try {
        await fetch(`/api/users/${selectedUser.uid}/credits`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amount, reason }),
        });
        setActionMsg(`${amount} credits granted to ${selectedUser.displayName ?? selectedUser.uid}.`);
        setModal(null);
        router.refresh();
      } catch {
        setActionMsg('Action failed. Please try again.');
      }
    });
  };

  const handleUnban = async (user: AdminUser) => {
    startTransition(async () => {
      await fetch(`/api/users/${user.uid}/unban`, { method: 'POST' });
      setActionMsg(`${user.displayName ?? user.uid} has been unbanned.`);
      router.refresh();
    });
  };

  return (
    <div className="space-y-6 animate-fade-in">
      <SectionHeader
        title="Users"
        subtitle={`${total.toLocaleString()} total users`}
      />

      {/* Action message */}
      {actionMsg && (
        <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-xl px-4 py-3 text-sm text-emerald-400 flex items-center justify-between">
          {actionMsg}
          <button onClick={() => setActionMsg(null)} className="text-emerald-600 hover:text-emerald-400">✕</button>
        </div>
      )}

      {/* Filters */}
      <Card className="p-4">
        <div className="flex flex-wrap gap-3">
          <div className="flex-1 min-w-48">
            <Input
              placeholder="Search by name, email, handle, UID…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && applyFilters()}
              icon={<span className="text-sm">🔍</span>}
            />
          </div>
          <Select
            options={[
              { value: 'all', label: 'All Plans' },
              { value: 'free', label: 'Free' },
              { value: 'weekly', label: 'Weekly' },
              { value: 'monthly', label: 'Monthly' },
              { value: 'yearly', label: 'Yearly' },
            ]}
            value={planFilter}
            onChange={(e) => setPlanFilter(e.target.value)}
          />
          <Select
            options={[
              { value: 'all', label: 'All Statuses' },
              { value: 'active', label: 'Active' },
              { value: 'trial', label: 'Trial' },
              { value: 'cancelled', label: 'Cancelled' },
              { value: 'expired', label: 'Expired' },
              { value: 'paused', label: 'Paused' },
            ]}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          />
          <Button variant="primary" onClick={applyFilters} loading={isPending}>
            Filter
          </Button>
        </div>
      </Card>

      {/* Table */}
      <Card className="p-0 overflow-hidden">
        {users.length === 0 ? (
          <EmptyState icon="👥" title="No users found" body="Try adjusting your search or filter criteria." />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>User</Th>
                <Th>Plan</Th>
                <Th>Status</Th>
                <Th>Credits</Th>
                <Th>Generations</Th>
                <Th>Last Active</Th>
                <Th>Joined</Th>
                <Th>Actions</Th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr key={user.uid} className="hover:bg-white/[0.02] transition-colors">
                  <Td>
                    <div>
                      <p className="font-semibold text-white text-sm">
                        {user.displayName ?? <span className="text-zinc-600 italic">No name</span>}
                      </p>
                      <p className="text-zinc-600 text-xs mt-0.5">@{user.handle}</p>
                      <p className="text-zinc-700 text-xs">{user.email ?? 'No email'}</p>
                    </div>
                  </Td>
                  <Td>{planBadge(user.plan)}</Td>
                  <Td>{statusBadge(user.planStatus, user.isBanned)}</Td>
                  <Td>
                    <span className={clsx(
                      'font-mono font-semibold text-sm',
                      user.credits === -1 ? 'text-brand-400' : user.credits < 10 ? 'text-red-400' : 'text-zinc-300',
                    )}>
                      {user.credits === -1 ? '∞' : user.credits.toLocaleString()}
                    </span>
                  </Td>
                  <Td>
                    <span className="font-mono text-sm text-zinc-400">{user.totalGenerations.toLocaleString()}</span>
                  </Td>
                  <Td>
                    <span className="text-xs text-zinc-500">
                      {user.lastActiveAt ? format(parseISO(user.lastActiveAt), 'MMM d, HH:mm') : '—'}
                    </span>
                  </Td>
                  <Td>
                    <span className="text-xs text-zinc-600">
                      {user.createdAt ? format(parseISO(user.createdAt), 'MMM d, yyyy') : '—'}
                    </span>
                  </Td>
                  <Td>
                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => { setSelectedUser(user); setModal('credits'); }}
                        title="Grant credits"
                      >
                        ✦
                      </Button>
                      {user.isBanned ? (
                        <Button size="sm" variant="ghost" onClick={() => handleUnban(user)} title="Unban">
                          ✓
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => { setSelectedUser(user); setModal('ban'); }}
                          title="Ban user"
                        >
                          🚫
                        </Button>
                      )}
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Pagination */}
      {nextCursor && (
        <div className="flex justify-center">
          <Button
            variant="secondary"
            onClick={() => {
              const sp = new URLSearchParams(params.toString());
              sp.set('cursor', nextCursor);
              router.push(`/users?${sp.toString()}`);
            }}
          >
            Load More
          </Button>
        </div>
      )}

      {/* Modals */}
      {modal === 'ban' && selectedUser && (
        <BanModal
          user={selectedUser}
          onClose={() => setModal(null)}
          onSubmit={handleBan}
          isPending={isPending}
        />
      )}
      {modal === 'credits' && selectedUser && (
        <GrantCreditsModal
          user={selectedUser}
          onClose={() => setModal(null)}
          onSubmit={handleGrantCredits}
          isPending={isPending}
        />
      )}
    </div>
  );
}

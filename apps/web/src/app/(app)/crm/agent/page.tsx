'use client';

import { AGENT_TYPE_LABEL, AGENT_TYPES, type AgentDto, type AgentSortField } from '@ff/shared';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, Select } from '@/components/ui/field';
import { PageHeader } from '@/components/ui/form-layout';
import { ConfirmDialog } from '@/components/ui/modal';
import { Status } from '@/components/ui/status';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

import { AgentDetailDrawer } from './agent-detail-drawer';
import { useOpenLinkedRow } from '@/lib/use-linked-search';
import { useMasterList } from '@/lib/use-master-list';

/** CRM → Agent (CLAUDE.md §6, §8). */
/** The link's `?open=` code is the record's own. */
const codeOf = (row: AgentDto) => row.code;

const ENDPOINT = '/api/tenant/crm/agents';

export default function AgentPage() {
  const { authorizedRequest, can } = useSession();
  const list = useMasterList<AgentDto, AgentSortField>(ENDPOINT, 'name');

  /** The agent whose details are open. Read-only; editing is its own route. */
  const [viewing, setViewing] = useState<AgentDto | null>(null);
  // A search result or a notification names one record: open it (owner, 2026-12-21).
  useOpenLinkedRow(list.rows, codeOf, setViewing);
  const [toToggle, setToToggle] = useState<AgentDto | null>(null);
  const [isToggling, setToggling] = useState(false);
  // CR-002. Deactivate retires a record that was real; Delete removes one
  // that never was. The server refuses if anything references it.
  const [toDelete, setToDelete] = useState<AgentDto | null>(null);
  const [isDeleting, setDeleting] = useState(false);

  const columns: DataTableColumn<AgentDto>[] = useMemo(
    () => [
      {
        id: 'name',
        header: 'Agent',
        sortable: true,
        // The name opens the agent. A list this wide cannot carry expert
        // areas, port coverage and networks as columns, and those are what
        // somebody choosing who to send an RFQ to actually needs.
        cell: (r) => (
          <button
            type="button"
            onClick={() => setViewing(r)}
            className="text-left text-harbour hover:underline"
          >
            {r.name}
          </button>
        ),
      },
      { id: 'country', header: 'Country', sortable: true, cell: (r) => r.country },
      { id: 'agentType', header: 'Type', cell: (r) => AGENT_TYPE_LABEL[r.agentType] },
      {
        id: 'expertAreas',
        header: 'Expert areas',
        cell: (r) =>
          r.expertAreas.length === 0 ? (
            <span className="text-steel">—</span>
          ) : (
            r.expertAreas.map((e) => e.name).join(', ')
          ),
      },
      {
        id: 'ports',
        header: 'Ports',
        align: 'right',
        numeric: true,
        cell: (r) => String(r.portCoverage.length),
      },
      {
        id: 'networks',
        header: 'Networks',
        cell: (r) =>
          r.networks.length === 0 ? (
            <span className="text-steel">—</span>
          ) : (
            r.networks.map((n) => n.name).join(', ')
          ),
      },
      {
        id: 'agreement',
        header: 'Agreement',
        cell: (r) =>
          r.agreementFile === null ? (
            <span className="text-steel">—</span>
          ) : (
            <span className="text-verified">Uploaded</span>
          ),
      },
      {
        id: 'isActive',
        header: 'Status',
        cell: (r) => (
          <Status tone={r.isActive ? 'active' : 'inactive'}>
            {r.isActive ? 'Active' : 'Inactive'}
          </Status>
        ),
      },
    ],
    [],
  );

  /** The list's search and filter, for Bulk email to select the same agents. */
  const emailQuery: Record<string, string> = {};
  if (list.searchInput.trim() !== '') emailQuery['search'] = list.searchInput.trim();
  const agentType = list.filters['agentType'];
  if (agentType !== undefined && agentType !== '') emailQuery['agentType'] = agentType;

  async function confirmToggle(): Promise<void> {
    if (toToggle === null) return;
    setToggling(true);
    try {
      await authorizedRequest(`${ENDPOINT}/${toToggle.id}/toggle-status`, { method: 'POST' });
      toast.success(toToggle.isActive ? 'Deactivated' : 'Activated');
      setToToggle(null);
      await list.reload();
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : 'Could not change the status.');
    } finally {
      setToggling(false);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (toDelete === null) return;
    setDeleting(true);
    try {
      await authorizedRequest(`/api/tenant/crm/agents/${toDelete.id}`, { method: 'DELETE' });
      toast.success('Agent deleted');
      setToDelete(null);
      await list.reload();
    } catch (error) {
      // The refusal names what still uses it, which is the point.
      toast.error(error instanceof ApiError ? error.message : 'Could not delete it.');
      setToDelete(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Agent"
        description="Overseas partners, what they handle, where they cover, and which networks they belong to."
        action={
          <>
            {/*
              Bulk email writes to the agents this list is filtered to, so
              it carries the filters with it — what the operator is looking at
              is who gets the letter.
            */}
            {can('CRM.AGENT.PRICE_EMAIL') && (
              <Button variant="secondary" asChild>
                <Link href={{ pathname: '/crm/agent/price-email', query: emailQuery }}>
                  Bulk email
                </Link>
              </Button>
            )}
            {can('CRM.AGENT.CREATE') && (
              <Button asChild>
                <Link href="/crm/agent/new">+ Add agent</Link>
              </Button>
            )}
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          placeholder="Search name, code or country"
          aria-label="Search agents"
          value={list.searchInput}
          onChange={(event) => list.setSearchInput(event.target.value)}
          className="w-full sm:w-72"
        />
        <Select
          aria-label="Filter by type"
          value={list.filters['agentType'] ?? ''}
          onChange={(event) => list.setFilter('agentType', event.target.value)}
          className="w-full sm:w-44"
        >
          <option value="">All types</option>
          {AGENT_TYPES.map((t) => (
            <option key={t} value={t}>
              {AGENT_TYPE_LABEL[t]}
            </option>
          ))}
        </Select>
      </div>

      {list.error !== null && (
        <p role="alert" className="rounded-manifest border border-alert/30 bg-alert/5 px-3 py-2 text-body text-alert">
          {list.error}
        </p>
      )}

      <DataTable
        columns={columns}
        rows={list.rows}
        getRowId={(r) => r.id}
        getCode={(r) => r.code}
        total={list.meta.total}
        page={list.page}
        limit={list.meta.limit}
        sortBy={list.sortBy}
        sortOrder={list.sortOrder}
        onSortChange={(by, order) => list.setSort(by as AgentSortField, order)}
        onPageChange={list.setPage}
        isPending={list.isPending}
        actions={(row) => (
          <>
            {can('CRM.AGENT.VIEW') && (
              <Button variant="text" size="inline" asChild>
                <Link href={`/crm/agent/${row.id}/pic`}>PIC</Link>
              </Button>
            )}
            {can('CRM.AGENT.EDIT') && (
              <Button variant="text" size="inline" asChild>
                <Link href={`/crm/agent/${row.id}/edit`}>Edit</Link>
              </Button>
            )}
            {can('CRM.AGENT.TOGGLE_STATUS') && (
              <Button
                variant={row.isActive ? 'destructive' : 'text'}
                size="inline"
                onClick={() => setToToggle(row)}
              >
                {row.isActive ? 'Deactivate' : 'Activate'}
              </Button>
            )}
            {can('CRM.AGENT.DELETE') && (
              <Button variant="destructive" size="inline" onClick={() => setToDelete(row)}>
                Delete
              </Button>
            )}
          </>
        )}
        empty={
          list.hasFilters ? (
            <EmptyState
              title="No agents match those filters"
              description="Try a different name, country or type, or clear the filters."
              action={
                <Button variant="secondary" onClick={list.clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="No agents yet"
              description="Add your first overseas partner so shipments have someone to hand off to."
              action={
                can('CRM.AGENT.CREATE') ? (
                  <Button asChild>
                    <Link href="/crm/agent/new">+ Add agent</Link>
                  </Button>
                ) : null
              }
            />
          )
        }
      />

      <ConfirmDialog
        open={toToggle !== null}
        onOpenChange={(open) => {
          if (!open) setToToggle(null);
        }}
        title={toToggle?.isActive === true ? 'Deactivate this agent?' : 'Activate this agent?'}
        message={
          toToggle === null
            ? ''
            : toToggle.isActive
              ? `${toToggle.name} will stop appearing on new shipments. Existing shipments are unaffected.`
              : `${toToggle.name} will be available again on new shipments.`
        }
        confirmLabel={toToggle?.isActive === true ? 'Deactivate' : 'Activate'}
        destructive={toToggle?.isActive === true}
        isPending={isToggling}
        onConfirm={() => void confirmToggle()}
      />

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open) setToDelete(null);
        }}
        title="Delete this agent?"
        message={
          toDelete === null
            ? ''
            : `${toDelete.name} will be removed from the list for good. This is for a agent added by mistake — if it has ever been used, deactivate it instead and nothing here will change.`
        }
        confirmLabel="Delete"
        destructive
        isPending={isDeleting}
        onConfirm={() => void confirmDelete()}
      />
      <AgentDetailDrawer agent={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}

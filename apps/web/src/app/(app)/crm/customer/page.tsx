'use client';

import {
  BUSINESS_AREA_LABEL,
  BUSINESS_AREAS,
  CUSTOMER_TYPE_LABEL,
  CUSTOMER_TYPES,
  type CustomerDto,
  type CustomerGroupDto,
  type CustomerSortField,
  type LookupOption,
} from '@ff/shared';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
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

import { CustomerDetailDrawer } from './customer-detail-drawer';
import { CustomerGroupForm } from './customer-group-form';
import { useOpenLinkedRow } from '@/lib/use-linked-search';
import { useMasterList } from '@/lib/use-master-list';

/** CRM → Customer (CLAUDE.md §6, §8). */
/** The link's `?open=` code is the record's own. */
const codeOf = (row: CustomerDto) => row.code;

const ENDPOINT = '/api/tenant/crm/customers';
/** Custom groups (owner, 2026-11-01). */
const GROUPS = '/api/tenant/crm/customer-groups';

export default function CustomerPage() {
  const { authorizedRequest, can } = useSession();
  const list = useMasterList<CustomerDto, CustomerSortField>(ENDPOINT, 'name');

  /* The commodity categories, for the filter beside the type. */
  const [sectors, setSectors] = useState<LookupOption[]>([]);
  useEffect(() => {
    void authorizedRequest<LookupOption[]>(`${ENDPOINT}/sectors`)
      .then(setSectors)
      .catch(() => setSectors([]));
  }, [authorizedRequest]);

  /*
   * Custom groups (owner, 2026-11-01): a named set of customers. Choosing one
   * filters the list to it, and Bulk email takes the filter with it.
   */
  const [groups, setGroups] = useState<CustomerGroupDto[]>([]);
  const loadGroups = useCallback(async () => {
    try {
      setGroups(await authorizedRequest<CustomerGroupDto[]>(GROUPS));
    } catch {
      setGroups([]);
    }
  }, [authorizedRequest]);
  useEffect(() => {
    void loadGroups();
  }, [loadGroups]);
  const groupId = list.filters['customerGroupId'] ?? '';
  const group = groups.find((g) => g.id === groupId) ?? null;
  /** The group form: null closed, `{ group: null }` creating, `{ group }` editing. */
  const [groupForm, setGroupForm] = useState<{ group: CustomerGroupDto | null } | null>(null);
  const [groupToDelete, setGroupToDelete] = useState<CustomerGroupDto | null>(null);
  const [isDeletingGroup, setDeletingGroup] = useState(false);

  /** The customer whose details are open. Read-only; editing is its own route. */
  const [viewing, setViewing] = useState<CustomerDto | null>(null);
  // A search result or a notification names one record: open it (owner, 2026-12-21).
  useOpenLinkedRow(list.rows, codeOf, setViewing);
  const [toToggle, setToToggle] = useState<CustomerDto | null>(null);
  const [isToggling, setToggling] = useState(false);
  // CR-002. Deactivate retires a record that was real; Delete removes one
  // that never was. The server refuses if anything references it.
  const [toDelete, setToDelete] = useState<CustomerDto | null>(null);
  const [isDeleting, setDeleting] = useState(false);

  const columns: DataTableColumn<CustomerDto>[] = useMemo(
    () => [
      {
        id: 'name',
        header: 'Customer',
        sortable: true,
        // The name opens the customer. Six columns cannot carry the volumes,
        // the opening balance, the salesman and the notes, and reading them
        // through the edit form is how a record gets changed by accident.
        /*
          Client decision, 2026-09-06: a customer with no salesman reads in
          --alert. Nobody is following them up, and on a list of two hundred
          that is invisible until somebody goes looking. Red is the product's
          "needs attention" colour (§12), and the Salesman column below says
          what the attention is for — colour alone is not information, and a
          reader with a colour vision deficiency gets the same answer there.
        */
        cell: (r) => (
          <button
            type="button"
            onClick={() => setViewing(r)}
            className={
              r.salesmanId === null
                ? 'text-left font-medium text-alert hover:underline'
                : 'text-left text-harbour hover:underline'
            }
            title={r.salesmanId === null ? 'No salesman assigned' : undefined}
          >
            {r.name}
          </button>
        ),
      },
      { id: 'country', header: 'Country', sortable: true, cell: (r) => r.country },
      {
        id: 'customerType',
        header: 'Type',
        cell: (r) => CUSTOMER_TYPE_LABEL[r.customerType],
      },
      {
        id: 'businessArea',
        header: 'Business',
        cell: (r) => BUSINESS_AREA_LABEL[r.businessArea],
      },
      { id: 'sector', header: 'Commodity', cell: (r) => r.industrySectorName },
      {
        id: 'salesman',
        header: 'Salesman',
        cell: (r) =>
          r.salesmanName === null ? (
            <span className="text-alert">Unassigned</span>
          ) : (
            r.salesmanName
          ),
      },
      {
        id: 'picCount',
        header: 'Contacts',
        align: 'right',
        numeric: true,
        cell: (r) => String(r.picCount),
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

  /** The list's search and filters, for Bulk email to select the same customers. */
  const emailQuery: Record<string, string> = {};
  if (list.searchInput.trim() !== '') emailQuery['search'] = list.searchInput.trim();
  for (const name of ['customerType', 'businessArea', 'industrySectorId', 'customerGroupId'] as const) {
    const value = list.filters[name];
    if (value !== undefined && value !== '') emailQuery[name] = value;
  }

  /** Out of the group shown, with an Undo that puts it straight back. */
  async function removeFromGroup(row: CustomerDto): Promise<void> {
    if (group === null) return;
    const from = group;
    try {
      await authorizedRequest(`${GROUPS}/${from.id}/members/${row.id}`, { method: 'DELETE' });
      toast.success(`${row.name} removed from ${from.name}`, {
        action: {
          label: 'Undo',
          onClick: () => {
            void authorizedRequest(`${GROUPS}/${from.id}/members`, { method: 'POST', body: { customerIds: [row.id] } })
              .then(async () => {
                toast.success(`${row.name} is back in ${from.name}`);
                await Promise.all([list.reload(), loadGroups()]);
              })
              .catch((error: unknown) => {
                toast.error(error instanceof ApiError ? error.message : 'Could not put the customer back.');
              });
          },
        },
      });
      await Promise.all([list.reload(), loadGroups()]);
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : 'Could not remove the customer from the group.');
    }
  }

  async function confirmDeleteGroup(): Promise<void> {
    if (groupToDelete === null) return;
    setDeletingGroup(true);
    try {
      await authorizedRequest(`${GROUPS}/${groupToDelete.id}`, { method: 'DELETE' });
      toast.success(`Group ${groupToDelete.name} deleted`);
      if (groupId === groupToDelete.id) list.setFilter('customerGroupId', '');
      setGroupToDelete(null);
      await loadGroups();
    } catch (error) {
      toast.error(error instanceof ApiError ? error.message : 'Could not delete the group.');
    } finally {
      setDeletingGroup(false);
    }
  }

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
      await authorizedRequest(`/api/tenant/crm/customers/${toDelete.id}`, { method: 'DELETE' });
      toast.success('Customer deleted');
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
        title="Customer"
        description="The shippers and consignees this workspace books for."
        action={
          <>
            {/*
              Bulk email writes to the customers this list is filtered to, so
              it carries the filters with it — what the operator is looking at
              is who gets the letter.
            */}
            {can('CRM.CUSTOMER.CREATE') && (
              <Button variant="secondary" onClick={() => setGroupForm({ group: null })}>
                Create custom group
              </Button>
            )}
            {can('CRM.CUSTOMER.PRICE_EMAIL') && (
              <Button variant="secondary" asChild>
                <Link href={{ pathname: '/crm/customer/price-email', query: emailQuery }}>
                  Bulk email
                </Link>
              </Button>
            )}
            {can('CRM.CUSTOMER.CREATE') && (
              <Button asChild>
                <Link href="/crm/customer/new">+ Add customer</Link>
              </Button>
            )}
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          placeholder="Search name, code, country, type or commodity"
          aria-label="Search customers"
          value={list.searchInput}
          onChange={(event) => list.setSearchInput(event.target.value)}
          className="w-full sm:w-72"
        />
        <Select
          aria-label="Filter by type"
          value={list.filters['customerType'] ?? ''}
          onChange={(event) => list.setFilter('customerType', event.target.value)}
          className="w-full sm:w-44"
        >
          <option value="">All types</option>
          {CUSTOMER_TYPES.map((t) => (
            <option key={t} value={t}>
              {CUSTOMER_TYPE_LABEL[t]}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Filter by business area"
          value={list.filters['businessArea'] ?? ''}
          onChange={(event) => list.setFilter('businessArea', event.target.value)}
          className="w-full sm:w-44"
        >
          <option value="">All business areas</option>
          {BUSINESS_AREAS.map((a) => (
            <option key={a} value={a}>
              {BUSINESS_AREA_LABEL[a]}
            </option>
          ))}
        </Select>
        {/*
          The commodity, which the client asked to filter by. It is the
          industry sector the form already calls Commodity category, so the
          label here follows the form rather than the column name.
        */}
        <Select
          aria-label="Filter by commodity"
          value={list.filters['industrySectorId'] ?? ''}
          onChange={(event) => list.setFilter('industrySectorId', event.target.value)}
          className="w-full sm:w-52"
        >
          <option value="">All commodities</option>
          {sectors.map((sector) => (
            <option key={sector.id} value={sector.id}>
              {sector.name}
            </option>
          ))}
        </Select>
        {groups.length > 0 && (
          <Select
            aria-label="Filter by group"
            value={groupId}
            onChange={(event) => list.setFilter('customerGroupId', event.target.value)}
            className="w-full sm:w-52"
          >
            <option value="">All groups</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {`${g.name} (${g.memberCount})`}
              </option>
            ))}
          </Select>
        )}
      </div>

      {group !== null && (
        // The group on show, and what can be done to it from here.
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border border-line bg-module-soft px-4 py-2.5">
          <p className="text-body text-hull">
            Showing the group <span className="font-semibold">{group.name}</span>
            <span className="text-steel">
              {' '}
              · <span className="font-mono tabular-nums">{group.memberCount}</span>{' '}
              {group.memberCount === 1 ? 'customer' : 'customers'}
            </span>
          </p>
          <div className="flex flex-wrap items-center gap-4 sm:ml-auto">
            {can('CRM.CUSTOMER.EDIT') && (
              <Button variant="text" size="inline" onClick={() => setGroupForm({ group })}>
                Add or remove customers
              </Button>
            )}
            {can('CRM.CUSTOMER.DELETE') && (
              <Button variant="destructive" size="inline" onClick={() => setGroupToDelete(group)}>
                Delete group
              </Button>
            )}
          </div>
        </div>
      )}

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
        onSortChange={(by, order) => list.setSort(by as CustomerSortField, order)}
        onPageChange={list.setPage}
        isPending={list.isPending}
        actions={(row) => (
          <>
            {group !== null && can('CRM.CUSTOMER.EDIT') && (
              <Button variant="destructive" size="inline" onClick={() => void removeFromGroup(row)}>
                Remove from group
              </Button>
            )}
            {can('CRM.CUSTOMER.VIEW') && (
              <Button variant="text" size="inline" asChild>
                <Link href={`/crm/customer/${row.id}/pic`}>PIC</Link>
              </Button>
            )}
            {can('CRM.CUSTOMER.EDIT') && (
              <Button variant="text" size="inline" asChild>
                <Link href={`/crm/customer/${row.id}/edit`}>Edit</Link>
              </Button>
            )}
            {can('CRM.CUSTOMER.TOGGLE_STATUS') && (
              <Button
                variant={row.isActive ? 'destructive' : 'text'}
                size="inline"
                onClick={() => setToToggle(row)}
              >
                {row.isActive ? 'Deactivate' : 'Activate'}
              </Button>
            )}
            {can('CRM.CUSTOMER.DELETE') && (
              <Button variant="destructive" size="inline" onClick={() => setToDelete(row)}>
                Delete
              </Button>
            )}
          </>
        )}
        empty={
          list.hasFilters ? (
            <EmptyState
              title="No customers match those filters"
              description="Try a different name, country or type, or clear the filters."
              action={
                <Button variant="secondary" onClick={list.clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="No customers yet"
              description="Add your first customer so inquiries and quotations have someone to quote for."
              action={
                can('CRM.CUSTOMER.CREATE') ? (
                  <Button asChild>
                    <Link href="/crm/customer/new">+ Add customer</Link>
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
        title={toToggle?.isActive === true ? 'Deactivate this customer?' : 'Activate this customer?'}
        message={
          toToggle === null
            ? ''
            : toToggle.isActive
              ? `${toToggle.name} will stop appearing on new inquiries and quotations. Existing shipments are unaffected.`
              : `${toToggle.name} will be available again on new inquiries and quotations.`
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
        title="Delete this customer?"
        message={
          toDelete === null
            ? ''
            : `${toDelete.name} will be removed from the list for good. This is for a customer added by mistake — if it has ever been used, deactivate it instead and nothing here will change.`
        }
        confirmLabel="Delete"
        destructive
        isPending={isDeleting}
        onConfirm={() => void confirmDelete()}
      />
      <ConfirmDialog
        open={groupToDelete !== null}
        onOpenChange={(open) => {
          if (!open) setGroupToDelete(null);
        }}
        title="Delete this group?"
        message={
          groupToDelete === null
            ? ''
            : `The group ${groupToDelete.name} will be removed from the filter. Its ${groupToDelete.memberCount} ${groupToDelete.memberCount === 1 ? 'customer stays' : 'customers stay'} exactly as they are — only the group goes.`
        }
        confirmLabel="Delete group"
        destructive
        isPending={isDeletingGroup}
        onConfirm={() => void confirmDeleteGroup()}
      />

      {groupForm !== null && (
        <CustomerGroupForm
          group={groupForm.group}
          onClose={() => setGroupForm(null)}
          onSaved={(saved) => {
            setGroupForm(null);
            void loadGroups();
            // A new group is shown straight away; an edited one is reloaded in place.
            if (groupForm.group === null) list.setFilter('customerGroupId', saved.id);
            else void list.reload();
          }}
        />
      )}

      <CustomerDetailDrawer customer={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}

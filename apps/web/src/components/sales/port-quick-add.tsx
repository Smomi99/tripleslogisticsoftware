'use client';

import {
  type InquiryReadNewPortDto,
  PORT_TYPE_LABEL,
  PORT_TYPES,
  type PortDto,
  type PortType,
} from '@ff/shared';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { CountrySelect } from '@/components/ui/country-select';
import { Field, Input, Select } from '@/components/ui/field';
import { Modal } from '@/components/ui/modal';
import { ApiError } from '@/lib/api-client';
import { useSession } from '@/lib/session';

/**
 * "Add as new port" from the New inquiry form (owner request, 2026-12-02) and
 * the Purchase rate screens (2026-12-03).
 *
 * Opens with what "Fill from message" read about a POL or POD the port list
 * does not have — the place, its country, sea or air — and adds it through the
 * ordinary Sea-Air Port create (`SETTING.SEA_AIR_PORT.CREATE`), so the code
 * checks and the duplicate refusal are the ones the Settings screen has.
 *
 * The port code is always typed by the person. A message never carries one,
 * and a guessed code would follow this port into every price list.
 */
export function PortQuickAdd({
  open,
  onOpenChange,
  initial,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: InquiryReadNewPortDto | null;
  onCreated: (port: PortDto) => void;
}) {
  const { authorizedRequest } = useSession();

  const [name, setName] = useState('');
  const [portCode, setPortCode] = useState('');
  const [country, setCountry] = useState('');
  const [type, setType] = useState<PortType>('SEAPORT');
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setSaving] = useState(false);

  // Each opening starts from the suggestion, with the code left for the person.
  useEffect(() => {
    if (!open || initial === null) return;
    setName(initial.name);
    setPortCode('');
    setCountry(initial.country ?? '');
    if (initial.type !== null) setType(initial.type);
    setError(null);
  }, [open, initial]);

  async function save(): Promise<void> {
    setError(null);
    if (name.trim() === '') {
      setError('Enter the port name.');
      return;
    }
    if (portCode.trim() === '') {
      setError('Enter the port code. It is not in the message, so check it before you add the port.');
      return;
    }
    if (country === '') {
      setError('Choose the country.');
      return;
    }

    setSaving(true);
    try {
      const created = await authorizedRequest<PortDto>('/api/tenant/setting/ports', {
        method: 'POST',
        body: { name: name.trim(), portCode: portCode.trim(), country, type },
      });
      toast.success('Port added');
      onCreated(created);
      onOpenChange(false);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not add the port. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !isSaving && onOpenChange(next)}
      title="Add a port"
      description="Adds it to Settings → Sea-Air Port for everyone in your workspace."
    >
      <div className="flex flex-col gap-4">
        <p className="rounded-manifest border border-signal/30 bg-signal/5 p-2 text-cell text-signal-ink">
          Filled from the message. The port code is not in the message: type it, and check
          the name and country.
        </p>

        <Field id="pq-name" label="Port name" required>
          <Input id="pq-name" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>

        <Field
          id="pq-code"
          label="Port code"
          required
          hint="UN/LOCODE for a seaport (e.g. BDCGP), IATA code for an airport (e.g. DAC)."
        >
          <Input
            id="pq-code"
            numeric
            value={portCode}
            autoFocus
            autoCapitalize="characters"
            autoComplete="off"
            onChange={(e) => setPortCode(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void save();
              }
            }}
          />
        </Field>

        <Field id="pq-country" label="Country" required>
          <CountrySelect
            id="pq-country"
            value={country}
            onChange={(e) => setCountry(e.target.value)}
          />
        </Field>

        <Field id="pq-type" label="Type" required>
          <Select id="pq-type" value={type} onChange={(e) => setType(e.target.value as PortType)}>
            {PORT_TYPES.map((value) => (
              <option key={value} value={value}>
                {PORT_TYPE_LABEL[value]}
              </option>
            ))}
          </Select>
        </Field>

        {error !== null && (
          <p role="alert" className="text-cell text-alert">
            {error}
          </p>
        )}

        <div className="flex flex-col-reverse gap-2 border-t border-line pt-4 sm:flex-row sm:items-center">
          <Button
            type="button"
            onClick={() => void save()}
            disabled={isSaving}
            className="max-sm:w-full"
          >
            {isSaving ? 'Adding…' : 'Add port'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={isSaving}
            onClick={() => onOpenChange(false)}
            className="max-sm:w-full"
          >
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  );
}

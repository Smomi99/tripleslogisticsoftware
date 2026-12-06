import {
  carryToLaterRoutes,
  type InquiryReadDraftDto,
  type InquiryReadResultDto,
  settleRouteField,
} from '@ff/shared';
import { describe, expect, it } from 'vitest';

/**
 * What the screen hands from one route of a message to the next, once the
 * person has saved it (or added the customer while filling it). Lives in
 * @ff/shared because the page calls it; tested here because the API suite is
 * where the tests run.
 */

function draft(overrides: Partial<InquiryReadDraftDto> = {}): InquiryReadDraftDto {
  return { origin: null, destination: null, prefill: {}, notMatched: [], newPorts: [], ...overrides };
}

/** The 2026-12-02 shape: one origin nobody's port list had, to two destinations. */
function twoRoutes(): InquiryReadResultDto {
  const originNote = {
    field: 'polId' as const,
    text: 'POL "CHATTOGRAM" matched no port in your list. Choose it from the list.',
  };
  return {
    drafts: [
      draft({ origin: 'CHATTOGRAM', destination: 'SANTOS', prefill: { podId: '5' }, notMatched: [originNote] }),
      draft({ origin: 'CHATTOGRAM', destination: 'PUERTO MOIN', prefill: { podId: '6' }, notMatched: [originNote] }),
    ],
    notMatched: [],
    newCustomer: { name: 'New Co', country: 'Bangladesh', customerType: 'EXPORTER', businessArea: 'OUTBOUND' },
  };
}

describe('carryToLaterRoutes', () => {
  it('gives the next route the customer and the POL chosen on the first, and drops the answered note', () => {
    const after = carryToLaterRoutes(twoRoutes(), 0, { customerId: '900', polId: '1', podId: '5' });
    const next = after.drafts[1]!;
    expect(next.prefill).toEqual({ customerId: '900', polId: '1', podId: '6' });
    expect(next.notMatched).toEqual([]);
    // The customer now exists, so nothing is offered for adding any more.
    expect(after.newCustomer).toBeNull();
  });

  it('never touches the route just saved, or one before it', () => {
    const before = twoRoutes();
    const after = carryToLaterRoutes(before, 0, { customerId: '900', polId: '1' });
    expect(after.drafts[0]).toEqual(before.drafts[0]);
  });

  it('does not carry a POD to a route that goes somewhere else', () => {
    const after = carryToLaterRoutes(twoRoutes(), 0, { podId: '5' });
    expect(after.drafts[1]!.prefill.podId).toBe('6');
  });

  it('carries a POD to a route that ends at the same place but starts elsewhere', () => {
    const result: InquiryReadResultDto = {
      drafts: [
        draft({ origin: 'Shanghai', destination: 'Chittagong' }),
        draft({ origin: 'Ningbo', destination: 'Chittagong' }),
      ],
      notMatched: [],
      newCustomer: null,
    };
    const after = carryToLaterRoutes(result, 0, { polId: '30', podId: '1' });
    expect(after.drafts[1]!.prefill).toEqual({ podId: '1' });
  });

  it('never overwrites a value the reader matched for a later route', () => {
    const result: InquiryReadResultDto = {
      drafts: [
        draft({ origin: 'Chittagong', destination: 'Santos' }),
        draft({ origin: 'Chittagong', destination: 'Moin', prefill: { customerId: '7', polId: '2' } }),
      ],
      notMatched: [],
      newCustomer: null,
    };
    const after = carryToLaterRoutes(result, 0, { customerId: '900', polId: '1' });
    expect(after.drafts[1]!.prefill).toEqual({ customerId: '7', polId: '2' });
  });

  it('does not invent a place match when the message named no origin', () => {
    const result: InquiryReadResultDto = {
      drafts: [draft({ destination: 'Santos' }), draft({ destination: 'Moin' })],
      notMatched: [],
      newCustomer: null,
    };
    const after = carryToLaterRoutes(result, 0, { polId: '1' });
    expect(after.drafts[1]!.prefill.polId).toBeUndefined();
  });

  it('keeps the customer offer when no customer was settled', () => {
    const after = carryToLaterRoutes(twoRoutes(), 0, { polId: '1' });
    expect(after.newCustomer).not.toBeNull();
  });

  it('is a no-op past the last route', () => {
    const before = twoRoutes();
    expect(carryToLaterRoutes(before, 5, { customerId: '900' })).toBe(before);
  });
});

describe('a port added while filling a route', () => {
  /** Both routes end at a place the list did not have. */
  function sameMissingPod(): InquiryReadResultDto {
    const note = { field: 'podId' as const, text: 'POD "PUERTO MOIN" is not in your port list.' };
    const offer = { field: 'podId' as const, name: 'Puerto Moin', country: 'Costa Rica', type: 'SEAPORT' as const };
    return {
      drafts: [
        draft({ origin: 'CHATTOGRAM', destination: 'PUERTO MOIN', notMatched: [note], newPorts: [offer] }),
        draft({ origin: 'MONGLA', destination: 'PUERTO MOIN', notMatched: [note], newPorts: [offer] }),
      ],
      notMatched: [],
      newCustomer: null,
    };
  }

  it('clears that route\u2019s note and offer, and nothing else on it', () => {
    const after = settleRouteField(sameMissingPod(), 0, 'podId');
    expect(after.drafts[0]!.notMatched).toEqual([]);
    expect(after.drafts[0]!.newPorts).toEqual([]);
    // The value is in the open form; the draft's prefill is left as it was.
    expect(after.drafts[0]!.prefill).toEqual({});
    // The other route is not touched by settling this one.
    expect(after.drafts[1]!.newPorts).toHaveLength(1);
  });

  it('hands the new port to a later route that ends at the same place, and withdraws its offer', () => {
    const after = carryToLaterRoutes(sameMissingPod(), 0, { podId: '77' });
    expect(after.drafts[1]!.prefill.podId).toBe('77');
    expect(after.drafts[1]!.notMatched).toEqual([]);
    expect(after.drafts[1]!.newPorts).toEqual([]);
  });
});

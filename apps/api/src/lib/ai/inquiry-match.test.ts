import { describe, expect, it } from 'vitest';

import {
  checkShipmentDate,
  type ContainerSizeRow,
  countryNameOf,
  matchBoxSize,
  matchCommodity,
  matchContainerSize,
  matchContainerType,
  matchCustomer,
  matchPort,
  movementFromPorts,
  normalizeName,
  type PortRow,
} from './inquiry-match';

describe('normalizeName', () => {
  it('lower-cases, drops accents and punctuation, and collapses spaces', () => {
    expect(normalizeName('  Café  Dhaka, Ltd.  ')).toBe('cafe dhaka ltd');
    expect(normalizeName('Marks & Spencer')).toBe('marks and spencer');
  });
});

describe('matchCustomer', () => {
  const customers = [
    { id: '1', name: 'ABC Apparels Limited' },
    { id: '2', name: 'Dhaka Denim Mills' },
    { id: '3', name: 'Delta Knitwear Ltd' },
    { id: '4', name: 'Delta Knitting Ltd' },
  ];

  it('treats Ltd and Limited as the same ending', () => {
    expect(matchCustomer('ABC Apparels Ltd', customers)).toEqual({ kind: 'match', id: '1' });
    expect(matchCustomer('abc apparels', customers)).toEqual({ kind: 'match', id: '1' });
  });

  it('matches a longer name that contains the customer as whole words', () => {
    expect(matchCustomer('ABC Apparels Bangladesh', customers)).toEqual({ kind: 'match', id: '1' });
  });

  it('will not guess from a fragment that is too short', () => {
    expect(matchCustomer('ABC', customers)).toEqual({ kind: 'none' });
  });

  it('refuses to choose between two customers that both fit', () => {
    expect(matchCustomer('Delta', customers)).toEqual({
      kind: 'ambiguous',
      names: ['Delta Knitwear Ltd', 'Delta Knitting Ltd'],
    });
  });

  it('matches nothing for a company that is not there', () => {
    expect(matchCustomer('Totally Other Traders', customers)).toEqual({ kind: 'none' });
    expect(matchCustomer('', customers)).toEqual({ kind: 'none' });
  });

  it('cannot be pointed at a row by naming its id', () => {
    expect(matchCustomer('1', customers)).toEqual({ kind: 'none' });
    expect(matchCustomer('id 2', customers)).toEqual({ kind: 'none' });
  });

  it('takes the start of a name, but never a word from the middle or the end', () => {
    expect(matchCustomer('Dhaka Denim', customers)).toEqual({ kind: 'match', id: '2' });
    expect(matchCustomer('Mills', customers)).toEqual({ kind: 'none' });
    expect(matchCustomer('Denim Mills', customers)).toEqual({ kind: 'none' });
    expect(matchCustomer('Denims', customers)).toEqual({ kind: 'none' });
  });
});

describe('matchPort', () => {
  const ports: PortRow[] = [
    { id: '10', name: 'Chattogram', portCode: 'BDCGP', country: 'Bangladesh' },
    { id: '11', name: 'Hamburg', portCode: 'DEHAM', country: 'Germany' },
    { id: '12', name: 'Port Klang', portCode: 'MYPKG', country: 'Malaysia' },
    { id: '13', name: 'Newcastle', portCode: 'GBNCL', country: 'United Kingdom' },
    { id: '14', name: 'Newcastle', portCode: 'AUNTL', country: 'Australia' },
    { id: '15', name: 'Dhaka', portCode: 'DAC', country: 'Bangladesh' },
    { id: '16', name: 'Chittagong ICD', portCode: 'BDICD', country: 'Bangladesh' },
  ];

  it('knows Chittagong and Chattogram are one port, whichever the list uses', () => {
    expect(matchPort('Chittagong', ports)).toEqual({ kind: 'match', id: '10' });
    expect(matchPort('Chattogram', ports)).toEqual({ kind: 'match', id: '10' });
    // …and a list that spells it the old way still matches the new spelling.
    const oldList: PortRow[] = [{ id: '1', name: 'Chittagong', portCode: 'BDCGP', country: 'Bangladesh' }];
    expect(matchPort('Chattogram', oldList)).toEqual({ kind: 'match', id: '1' });
  });

  it('ignores a trailing country, "port" and punctuation', () => {
    expect(matchPort('Chittagong, Bangladesh', ports)).toEqual({ kind: 'match', id: '10' });
    expect(matchPort('Chittagong Port', ports)).toEqual({ kind: 'match', id: '10' });
    expect(matchPort('Hamburg Germany', ports)).toEqual({ kind: 'match', id: '11' });
    expect(matchPort('Klang', ports)).toEqual({ kind: 'match', id: '12' });
  });

  it('takes an exact port code over a name', () => {
    expect(matchPort('bdcgp', ports)).toEqual({ kind: 'match', id: '10' });
    expect(matchPort('DAC', ports)).toEqual({ kind: 'match', id: '15' });
  });

  it('will not pick between two ports with the same name', () => {
    expect(matchPort('Newcastle', ports)).toEqual({
      kind: 'ambiguous',
      names: ['Newcastle', 'Newcastle'],
    });
  });

  it('prefers the exact port to a longer name that contains it', () => {
    expect(matchPort('Chittagong', ports)).toEqual({ kind: 'match', id: '10' });
  });

  it('matches nothing for a place that is not in the list', () => {
    expect(matchPort('Atlantis', ports)).toEqual({ kind: 'none' });
  });

  it('does not settle for a different facility that merely starts the same way', () => {
    const onlyDepot: PortRow[] = [
      { id: '16', name: 'Chittagong ICD', portCode: 'BDICD', country: 'Bangladesh' },
    ];
    expect(matchPort('Chittagong', onlyDepot)).toEqual({ kind: 'none' });
  });
});

describe('matchCommodity', () => {
  const items = [
    { id: '1', name: 'Garments' },
    { id: '2', name: 'Machinery Spare Parts' },
  ];

  it('treats singular and plural as the same goods', () => {
    expect(matchCommodity('garment', items)).toEqual({ kind: 'match', id: '1' });
    expect(matchCommodity('Ready-made garments', items)).toEqual({ kind: 'match', id: '1' });
  });

  it('leaves goods that are not on the list unmatched', () => {
    expect(matchCommodity('frozen shrimp', items)).toEqual({ kind: 'none' });
  });
});

describe('movementFromPorts', () => {
  const home = { country: 'Bangladesh' };
  const abroad = { country: 'Germany' };

  it('is outbound when cargo starts at home and inbound when it ends there', () => {
    expect(movementFromPorts('Bangladesh', home, abroad)).toBe('OUTBOUND');
    expect(movementFromPorts('Bangladesh', abroad, home)).toBe('INBOUND');
    expect(movementFromPorts('bangladesh', home, null)).toBe('OUTBOUND');
  });

  it('will not call a lane that does not touch home, or one it cannot see', () => {
    expect(movementFromPorts('Bangladesh', abroad, { country: 'China' })).toBeNull();
    expect(movementFromPorts('Bangladesh', home, home)).toBeNull();
    expect(movementFromPorts('Bangladesh', null, null)).toBeNull();
    expect(movementFromPorts(null, home, abroad)).toBeNull();
  });
});

describe('checkShipmentDate', () => {
  const today = '2026-12-02';

  it('keeps a real date that is today or later', () => {
    expect(checkShipmentDate('2027-01-20', today)).toEqual({ date: '2027-01-20' });
    expect(checkShipmentDate('2026-12-02', today)).toEqual({ date: '2026-12-02' });
  });

  it('says so when it leaves a date out', () => {
    expect(checkShipmentDate('2026-11-30', today).note).toMatch(/already past/);
    expect(checkShipmentDate('2027-02-30', today).note).toMatch(/not a real date/);
    expect(checkShipmentDate('20 Jan', today).note).toMatch(/could not be read/);
  });

  it('is silent when the message gave no date', () => {
    expect(checkShipmentDate(null, today)).toEqual({});
    expect(checkShipmentDate('  ', today)).toEqual({});
  });
});

describe('countryNameOf', () => {
  it('returns the CRM list’s own spelling', () => {
    expect(countryNameOf('bangladesh')).toBe('Bangladesh');
    expect(countryNameOf(' Costa Rica ')).toBe('Costa Rica');
    expect(countryNameOf('BD')).toBe('Bangladesh');
  });

  it('offers nothing it does not know', () => {
    expect(countryNameOf('Narnia')).toBeNull();
    expect(countryNameOf('')).toBeNull();
    expect(countryNameOf(null)).toBeNull();
  });
});

describe('matchContainerSize', () => {
  const sizes: ContainerSizeRow[] = [
    { id: '1', code: '20STD', name: "20' Standard" },
    { id: '2', code: '40STD', name: "40' Standard" },
    { id: '3', code: '40HC', name: "40' High Cube" },
    { id: '4', code: '45FT', name: "45'" },
  ];

  it('reads the ways a message writes a size', () => {
    for (const text of ['40HC', '40ft HC', "40' high cube", '40HQ', '40 hi-cube']) {
      expect(matchContainerSize(text, sizes), text).toEqual({ kind: 'match', id: '3' });
    }
    for (const text of ['20GP', "20'DV", '20 STD', '20ft standard', '20DC']) {
      expect(matchContainerSize(text, sizes), text).toEqual({ kind: 'match', id: '1' });
    }
  });

  it('takes the only size of a length when its code gives no height', () => {
    expect(matchContainerSize('45HC', sizes)).toEqual({ kind: 'match', id: '4' });
    expect(matchContainerSize('45', sizes)).toEqual({ kind: 'match', id: '4' });
    expect(matchContainerSize('20', sizes)).toEqual({ kind: 'match', id: '1' });
  });

  it('does not read a count written against the size as a length', () => {
    expect(matchContainerSize('2x40HC', sizes)).toEqual({ kind: 'match', id: '3' });
  });

  it('leaves the choice to the person when the height decides and is not given', () => {
    expect(matchContainerSize('40ft', sizes)).toEqual({ kind: 'ambiguous', names: ['40STD', '40HC'] });
  });

  it('matches nothing it does not have', () => {
    expect(matchContainerSize('53HC', sizes)).toEqual({ kind: 'none' });
    expect(matchContainerSize('container', sizes)).toEqual({ kind: 'none' });
  });
});

describe('matchContainerSize — a workspace whose codes say FT, with a flat rack', () => {
  // The owner's own columns (2026-12-06), units the grid also lists included.
  const sizes: ContainerSizeRow[] = [
    { id: '1', code: 'DAY', name: 'Day' },
    { id: '2', code: 'KG', name: 'Kg' },
    { id: '3', code: '20FR', name: "20' Flat Rack" },
    { id: '4', code: 'CBM', name: 'CBM' },
    { id: '5', code: '20FT', name: '20 Feet' },
    { id: '6', code: '40FT', name: '40 Feet' },
    { id: '7', code: '40HC', name: "40' High Cube" },
    { id: '8', code: '45FT', name: '45 Feet' },
    { id: '9', code: 'BL', name: 'BL' },
  ];

  it('takes a plain 20-footer as the dry 20FT, never the flat rack', () => {
    for (const text of ['20ft', '20', "20'", '20GP', '20 STD', '20DC']) {
      expect(matchContainerSize(text, sizes), text).toEqual({ kind: 'match', id: '5' });
    }
  });

  it('takes a size written as one of the codes as that one', () => {
    expect(matchContainerSize('40ft', sizes)).toEqual({ kind: 'match', id: '6' });
    expect(matchContainerSize("40 ft", sizes)).toEqual({ kind: 'match', id: '6' });
    expect(matchContainerSize('45FT', sizes)).toEqual({ kind: 'match', id: '8' });
  });

  it('reads the height against the one code that says none', () => {
    for (const text of ['40GP', '40DC', 'D4', "40' standard"]) {
      expect(matchContainerSize(text, sizes), text).toEqual({ kind: 'match', id: '6' });
    }
    for (const text of ['40ft HC', '40HQ', "40' high cube"]) {
      expect(matchContainerSize(text, sizes), text).toEqual({ kind: 'match', id: '7' });
    }
  });

  it('still leaves a bare 40 to the person', () => {
    expect(matchContainerSize('40', sizes)).toEqual({ kind: 'ambiguous', names: ['40FT', '40HC'] });
  });

  it('puts a flat rack on the flat rack, and a reefer on no dry size', () => {
    for (const text of ['20FR', '20 flat rack', "20' FR"]) {
      expect(matchContainerSize(text, sizes), text).toEqual({ kind: 'match', id: '3' });
    }
    expect(matchContainerSize('20 reefer', sizes)).toEqual({ kind: 'none' });
  });

  it('places an inquiry box by its size and the type beside it', () => {
    expect(matchBoxSize('20ft', null, sizes)).toEqual({ kind: 'match', id: '5' });
    expect(matchBoxSize('20ft', 'dry', sizes)).toEqual({ kind: 'match', id: '5' });
    expect(matchBoxSize('20ft', 'flat rack', sizes)).toEqual({ kind: 'match', id: '3' });
    // No reefer column: the dry one of its length, where the type says Reefer.
    expect(matchBoxSize('20ft', 'reefer', sizes)).toEqual({ kind: 'match', id: '5' });
    expect(matchBoxSize('20RF', null, sizes)).toEqual({ kind: 'match', id: '5' });
    expect(matchBoxSize('20FR', null, sizes)).toEqual({ kind: 'match', id: '3' });
  });
});

describe('matchContainerType', () => {
  const types = [
    { id: '1', name: 'Dry' },
    { id: '2', name: 'Reefer' },
    { id: '3', name: 'Flat Rack' },
    { id: '4', name: 'Open Top' },
  ];

  it('knows the words and the shorthand', () => {
    expect(matchContainerType('reefer', types)).toEqual({ kind: 'match', id: '2' });
    expect(matchContainerType('Refrigerated', types)).toEqual({ kind: 'match', id: '2' });
    expect(matchContainerType('RF', types)).toEqual({ kind: 'match', id: '2' });
    expect(matchContainerType('open top', types)).toEqual({ kind: 'match', id: '4' });
    expect(matchContainerType('flatrack', types)).toEqual({ kind: 'match', id: '3' });
    expect(matchContainerType('dry van', types)).toEqual({ kind: 'match', id: '1' });
  });

  it('matches nothing for a box the list does not have', () => {
    expect(matchContainerType('tank', types)).toEqual({ kind: 'none' });
    expect(matchContainerType('', types)).toEqual({ kind: 'none' });
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatCurrency } from '../src/services/giving/model.ts';
import { buildFundamentalDisplayCells } from '../src/services/stock-fundamentals-display.ts';
import { formatAwardAmount } from '../src/services/usa-spending.ts';

function freeCashFlow(value: number, currency = 'USD'): string | undefined {
  const cells = buildFundamentalDisplayCells({ freeCashflow: value, financialCurrency: currency } as never);
  return cells.find((cell) => cell.label === 'Free Cash Flow')?.value;
}

describe('compact formatters pick the unit after rounding', () => {
  it('promotes free cash flow that rounds up to 1000 of a unit', () => {
    assert.equal(freeCashFlow(999_949_999), '$999.9M');
    assert.equal(freeCashFlow(999_950_000), '$1.0B');
    assert.equal(freeCashFlow(1_000_000_000), '$1.0B');
    assert.equal(freeCashFlow(1_049_999_999), '$1.0B');
    assert.equal(freeCashFlow(999_499), '$999K');
    assert.equal(freeCashFlow(999_600), '$1.0M');
    assert.equal(freeCashFlow(1_000_000), '$1.0M');
    assert.equal(freeCashFlow(999.4), '$999');
    assert.equal(freeCashFlow(999.6), '$1K');
    assert.equal(freeCashFlow(1_000), '$1K');
  });

  it('promotes negative and non-USD free cash flow the same way', () => {
    assert.equal(freeCashFlow(-999_950_000), '-$1.0B');
    assert.equal(freeCashFlow(-999_600), '-$1.0M');
    assert.equal(freeCashFlow(-999_499), '-$999K');
    assert.equal(freeCashFlow(999_600, 'eur'), 'EUR 1.0M');
  });

  it('promotes award amounts that round up to 1000 of a unit', () => {
    assert.equal(formatAwardAmount(999_949_999), '$999.9M');
    assert.equal(formatAwardAmount(999_950_000), '$1.0B');
    assert.equal(formatAwardAmount(1_000_000_000), '$1.0B');
    assert.equal(formatAwardAmount(999_499), '$999K');
    assert.equal(formatAwardAmount(999_600), '$1.0M');
    assert.equal(formatAwardAmount(1_000_000), '$1.0M');
    assert.equal(formatAwardAmount(999.4), '$999');
    assert.equal(formatAwardAmount(999.6), '$1K');
    assert.equal(formatAwardAmount(1_000), '$1K');
    assert.equal(formatAwardAmount(0), '$0');
  });

  it('promotes nearest-rounded giving currency that rounds up to 1000 of a unit', () => {
    assert.equal(formatCurrency(999_949_999), '$999.9M');
    assert.equal(formatCurrency(999_950_000), '$1.0B');
    assert.equal(formatCurrency(1_000_000_000), '$1.0B');
    assert.equal(formatCurrency(999_499), '$999K');
    assert.equal(formatCurrency(999_600), '$1.0M');
    assert.equal(formatCurrency(1_000_000), '$1.0M');
    assert.equal(formatCurrency(999.4), '$999');
    assert.equal(formatCurrency(999.6), '$1K');
    assert.equal(formatCurrency(1_000), '$1K');
  });

  it('keeps round-down giving currency in the lower unit', () => {
    assert.equal(formatCurrency(999_950_000, 'down'), '$999.9M');
    assert.equal(formatCurrency(999_600, 'down'), '$999K');
    assert.equal(formatCurrency(999.6, 'down'), '$999');
    assert.equal(formatCurrency(1_000_000, 'down'), '$1.0M');
  });
});

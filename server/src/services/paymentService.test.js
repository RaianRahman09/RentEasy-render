const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateMoveOutFine, resolveUnpaidStatus } = require('./paymentService');

test('a checkout that is still waiting for a card is open, not failed', () => {
  assert.equal(resolveUnpaidStatus('open', { status: 'requires_payment_method' }), 'open');
  assert.equal(resolveUnpaidStatus('processing', { status: 'requires_payment_method' }), 'open');
  assert.equal(resolveUnpaidStatus('open', { status: 'requires_action' }), 'open');
});

test('a declined card is failed, and stays failed until it is retried', () => {
  const declined = { status: 'requires_payment_method', last_payment_error: { message: 'Card declined' } };
  assert.equal(resolveUnpaidStatus('open', declined), 'failed');
  assert.equal(resolveUnpaidStatus('failed', { status: 'requires_payment_method' }), 'failed');
  assert.equal(resolveUnpaidStatus('failed', { status: 'processing' }), 'processing');
});

test('a closed checkout is canceled', () => {
  assert.equal(resolveUnpaidStatus('open', { status: 'canceled' }), 'canceled');
});

const lateRental = { moveOutNoticeMonth: '2026-12', moveOutNoticeGivenAt: new Date(2026, 11, 10) };

test('notice in the move-out month costs one month of rent', () => {
  assert.equal(calculateMoveOutFine({ rental: lateRental, rent: 20000, payments: [] }), 20000);
});

test('the fine is owed once, even if the rent changes after it is paid', () => {
  const payments = [{ status: 'succeeded', penaltyAmount: 20000 }];
  assert.equal(calculateMoveOutFine({ rental: lateRental, rent: 50000, payments }), 0);
});

test('a failed fine payment does not clear the fine', () => {
  const payments = [{ status: 'failed', penaltyAmount: 20000 }];
  assert.equal(calculateMoveOutFine({ rental: lateRental, rent: 20000, payments }), 20000);
});

test("no fine with a month's notice", () => {
  const rental = { ...lateRental, moveOutNoticeMonth: '2027-01' };
  assert.equal(calculateMoveOutFine({ rental, rent: 20000, payments: [] }), 0);
});

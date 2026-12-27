const Rental = require('../models/Rental');
const { loadRentalPayments, cancelCheckouts } = require('./paymentService');

// How long an unpaid rental keeps a home reserved. Opening the checkout restarts the clock.
const HOLD_MINUTES = 30;

const newHoldExpiry = () => new Date(Date.now() + HOLD_MINUTES * 60 * 1000);

const releaseUnpaidRental = async (rental) => {
  if (rental.holdExpiresAt > new Date()) return false;

  const { activePayments, openCheckouts, allChecked } = await loadRentalPayments(rental._id);
  if (activePayments.length || !allChecked) return false;
  // Close the old checkout first, so its tenant can no longer pay for a home someone else is taking.
  if (!(await cancelCheckouts(openCheckouts))) return false;

  // Matching holdExpiresAt means this does nothing if the tenant came back in the meantime.
  const released = await Rental.findOneAndUpdate(
    { _id: rental._id, status: 'active', holdExpiresAt: rental.holdExpiresAt ?? null },
    { status: 'expired', endedAt: new Date() }
  );
  return Boolean(released);
};

// True when no other tenant is renting this listing, after releasing any unpaid rental that ran out of time.
const isListingFreeFor = async (listingId, tenantId) => {
  const others = await Rental.find({ listingId, tenantId: { $ne: tenantId }, status: 'active' });
  for (const rental of others) {
    if (!(await releaseUnpaidRental(rental))) return false;
  }
  return true;
};

module.exports = { HOLD_MINUTES, newHoldExpiry, isListingFreeFor };

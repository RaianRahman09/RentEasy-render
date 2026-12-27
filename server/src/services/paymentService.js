const stripeSdk = require('stripe');
const Listing = require('../models/Listing');
const Payment = require('../models/Payment');
const Rental = require('../models/Rental');
const { createNotification } = require('../services/notificationService');
const { addMonths, compareMonths, currentMonth } = require('../utils/months');

const stripe = stripeSdk(process.env.STRIPE_SECRET_KEY || 'sk_test_missing');

// Stripe can still take money for a payment in one of these states.
const PAYABLE_INTENT_STATUSES = ['requires_payment_method', 'requires_confirmation', 'requires_action'];
// Checkouts that never became a payment, so they are left out of payment lists.
const HIDDEN_PAYMENT_STATUSES = ['open', 'canceled'];

const extractCharge = async (paymentIntent) => {
  // `charges` is only sent by webhook endpoints set to an API version older than 2022-11-15.
  const charge = paymentIntent?.latest_charge || paymentIntent?.charges?.data?.[0];
  if (!charge || charge.receipt_url) return charge || null;
  const chargeId = charge.id || charge;
  try {
    return await stripe.charges.retrieve(chargeId);
  } catch (err) {
    // A missing receipt link must not stop a completed payment from being recorded.
    console.error('Failed to load Stripe charge', chargeId, err.message || err);
    return { id: chargeId };
  }
};

const finalizeSucceededPayment = async (payment, paymentIntent, options = {}) => {
  if (payment.status === 'succeeded') return payment;
  payment.status = 'succeeded';
  payment.paidAt = new Date();
  const charge = await extractCharge(paymentIntent);
  payment.stripeChargeId = charge?.id || payment.stripeChargeId;
  payment.receiptUrl = charge?.receipt_url || payment.receiptUrl;

  const [listing, rental] = await Promise.all([
    Listing.findById(payment.listingId),
    Rental.findById(payment.rentalId),
  ]);

  await payment.save();

  if (rental?.status === 'active' && listing && listing.status !== 'archived') {
    listing.status = 'archived';
    await listing.save();
  }

  if (options.notify !== false) {
    try {
      const listingTitle = listing?.title || 'listing';
      await createNotification({
        userId: payment.tenantId,
        eventType: 'PAYMENT_SUCCEEDED',
        eventId: payment._id,
        type: 'PAYMENT',
        title: 'Payment successful',
        body: `Your rent payment for ${listingTitle} was successful.`,
        link: '/dashboard/tenant',
        metadata: { paymentId: payment._id },
      });
      await createNotification({
        userId: payment.landlordId,
        eventType: 'PAYMENT_SUCCEEDED',
        eventId: payment._id,
        type: 'PAYMENT',
        title: 'Rent payment received',
        body: `A tenant paid rent for ${listingTitle}.`,
        link: '/dashboard/landlord/payments',
        metadata: { paymentId: payment._id },
      });
    } catch (notifyErr) {
      console.error('Failed to send payment notifications', notifyErr);
    }
  }

  return payment;
};

// Never overwrites a succeeded payment, because Stripe's events can arrive late or out of order.
const setUnpaidStatus = async (payment, status, extra = {}) => {
  const saved = await Payment.findOneAndUpdate(
    { _id: payment._id, status: { $ne: 'succeeded' } },
    { status, ...extra },
    { new: true }
  );
  payment.status = saved ? saved.status : 'succeeded';
  return Boolean(saved);
};

const finalizeFailedPayment = async (payment, paymentIntent, options = {}) => {
  if (['failed', 'succeeded'].includes(payment.status)) return payment;
  const failureReason = paymentIntent?.last_payment_error?.message;
  const recorded = await setUnpaidStatus(payment, 'failed', failureReason ? { failureReason } : {});
  if (recorded && options.notify !== false) {
    try {
      await createNotification({
        userId: payment.tenantId,
        eventType: 'PAYMENT_FAILED',
        eventId: payment._id,
        type: 'PAYMENT',
        title: 'Payment failed',
        body: 'Your payment could not be completed. Please try again.',
        link: '/dashboard/tenant',
        metadata: { paymentId: payment._id },
      });
    } catch (notifyErr) {
      console.error('Failed to send payment failure notification', notifyErr);
    }
  }
  return payment;
};

// What our record should say while Stripe has not completed the payment. Waiting for a card is not a failure.
const resolveUnpaidStatus = (currentStatus, paymentIntent) => {
  if (['processing', 'requires_capture'].includes(paymentIntent.status)) return 'processing';
  if (currentStatus === 'failed' || paymentIntent.last_payment_error) return 'failed';
  return paymentIntent.status === 'canceled' ? 'canceled' : 'open';
};

// Updates our record from Stripe and returns Stripe's version of the payment.
const syncPayment = async (payment, options = {}) => {
  let paymentIntent;
  try {
    paymentIntent = await stripe.paymentIntents.retrieve(payment.stripePaymentIntentId, {
      expand: ['latest_charge'],
    });
  } catch (err) {
    // Stripe does not know this payment (for example after changing keys), so it can never be charged.
    if (err?.code !== 'resource_missing') throw err;
    paymentIntent = { status: 'canceled' };
  }

  if (paymentIntent.status === 'succeeded') {
    await finalizeSucceededPayment(payment, paymentIntent, options);
    return paymentIntent;
  }
  const status = resolveUnpaidStatus(payment.status, paymentIntent);
  if (status === 'failed') {
    await finalizeFailedPayment(payment, paymentIntent, options);
  } else if (status !== payment.status) {
    await setUnpaidStatus(payment, status);
  }
  return paymentIntent;
};

const reconcileProcessingPayments = async (payments = [], options = {}) => {
  const pending = payments.filter(
    (payment) => ['open', 'processing'].includes(payment.status) && payment.stripePaymentIntentId
  );
  await Promise.all(
    pending.map((payment) =>
      syncPayment(payment, options).catch((err) => {
        console.error('Failed to reconcile payment', payment._id, err.message || err);
      })
    )
  );
  return payments;
};

// Loads a rental's payments after checking every unfinished or failed one with Stripe.
// - activePayments: paid, or being processed by the bank. Their months must not be charged again.
// - openCheckouts: not paid yet, but still payable.
// - allChecked: false when Stripe could not be reached, so an earlier payment may have gone through.
const loadRentalPayments = async (rentalId) => {
  const payments = await Payment.find({ rentalId });
  const openCheckouts = [];
  let allChecked = true;
  await Promise.all(
    payments
      .filter((payment) => ['open', 'processing', 'failed'].includes(payment.status) && payment.stripePaymentIntentId)
      .map(async (payment) => {
        try {
          const paymentIntent = await syncPayment(payment, { notify: false });
          if (PAYABLE_INTENT_STATUSES.includes(paymentIntent.status)) {
            openCheckouts.push({ payment, paymentIntent });
          }
        } catch (err) {
          allChecked = false;
          console.error('Failed to check payment with Stripe', payment._id, err.message || err);
        }
      })
  );
  const activePayments = payments.filter((payment) => ['succeeded', 'processing'].includes(payment.status));
  return { activePayments, openCheckouts, allChecked };
};

// Closes checkouts so they can no longer be paid. Returns false if Stripe refuses, e.g. because one was just paid.
const cancelCheckouts = async (checkouts) => {
  for (const { payment } of checkouts) {
    try {
      await stripe.paymentIntents.cancel(payment.stripePaymentIntentId);
    } catch (err) {
      console.error('Failed to cancel checkout', payment._id, err.message || err);
      return false;
    }
    if (payment.status !== 'failed') await setUnpaidStatus(payment, 'canceled');
  }
  return true;
};

// One month's rent when the tenant gave less than a month's notice. It is only owed once.
const calculateMoveOutFine = ({ rental, rent, payments }) => {
  const noticeMonth = currentMonth(rental.moveOutNoticeGivenAt || new Date());
  const isLateNotice = compareMonths(rental.moveOutNoticeMonth, addMonths(noticeMonth, 1)) < 0;
  const isPaid = payments.some((payment) => payment.status === 'succeeded' && payment.penaltyAmount > 0);
  return isLateNotice && !isPaid ? rent : 0;
};

module.exports = {
  HIDDEN_PAYMENT_STATUSES,
  finalizeSucceededPayment,
  finalizeFailedPayment,
  resolveUnpaidStatus,
  syncPayment,
  reconcileProcessingPayments,
  loadRentalPayments,
  cancelCheckouts,
  calculateMoveOutFine,
};

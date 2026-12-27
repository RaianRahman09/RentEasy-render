const mongoose = require('mongoose');
const { MONTH_REGEX } = require('../utils/months');

const RentalSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    landlordId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    listingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Listing', required: true },
    startMonth: { type: String, required: true, match: MONTH_REGEX },
    status: { type: String, enum: ['active', 'ended', 'expired'], default: 'active' },
    // While nothing has been paid, the home is only reserved until this time.
    holdExpiresAt: { type: Date },
    moveOutNoticeMonth: { type: String, match: MONTH_REGEX },
    moveOutNoticeGivenAt: { type: Date },
    endMonth: { type: String, match: MONTH_REGEX },
    endedAt: { type: Date },
  },
  { timestamps: true }
);

RentalSchema.index(
  { tenantId: 1, listingId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } }
);
// Only one tenant can rent a listing at a time.
RentalSchema.index({ listingId: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
RentalSchema.index({ tenantId: 1, status: 1 });
RentalSchema.index({ listingId: 1, status: 1 });

const Rental = mongoose.model('Rental', RentalSchema);

// The one-tenant index cannot be built while a listing still has two active rentals from before it existed.
Rental.on('index', (err) => {
  if (err) console.error('Rental index not built:', err.message);
});

module.exports = Rental;

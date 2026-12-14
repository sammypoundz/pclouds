const BILLING_PLAN_MONTHS = {
  monthly: 1,
  quarterly: 3,
  biannual: 6,
  annual: 12,
};

const roundMoney = (amount) =>
  Math.round((amount + Number.EPSILON) * 100) / 100;

export function getPaystackNgnCharge(invoice, billingPlan) {
  const months = BILLING_PLAN_MONTHS[billingPlan];
  if (!months) return null;

  const ngnBaseAmount = invoice.currency === "NGN"
    ? invoice.total
    : invoice.currency === "USD" &&
        invoice.equivalentCurrency === "NGN" &&
        Number.isFinite(invoice.equivalentAmount)
      ? invoice.equivalentAmount
      : null;
  if (!Number.isFinite(ngnBaseAmount) || ngnBaseAmount <= 0) return null;

  const charge = invoice.annualPeriodTotal === true
    ? ngnBaseAmount
    : ngnBaseAmount * months;
  const roundedCharge = roundMoney(charge);
  return Number.isFinite(roundedCharge) && roundedCharge > 0
    ? roundedCharge
    : null;
}

export function toPaystackKobo(amountNgn) {
  if (!Number.isFinite(amountNgn) || amountNgn <= 0) return null;
  const kobo = Math.round((amountNgn + Number.EPSILON) * 100);
  return Number.isSafeInteger(kobo) && kobo > 0 ? kobo : null;
}

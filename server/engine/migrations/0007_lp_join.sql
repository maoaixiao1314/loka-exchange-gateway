-- An LP who joins after opening has no opening contribution. Their payments are in lp_capital_events.
ALTER TABLE lp_contributions DROP CONSTRAINT lp_contributions_amount_cents_check;
ALTER TABLE lp_contributions ADD CONSTRAINT lp_contributions_amount_cents_check
  CHECK (amount_cents > 0 OR (amount_cents = 0 AND tranche = 'senior'));

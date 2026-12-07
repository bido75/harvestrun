-- MASTER_SPEC slice 1: new enum values live in their own migration because Postgres cannot use an
-- enum value in the same transaction that adds it.
alter type order_status add value if not exists 'substitution_pending' after 'preparing';

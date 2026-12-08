-- Live livestock listings: the new category lives in its own migration because Postgres cannot use
-- an enum value in the same transaction that adds it.
alter type item_category add value if not exists 'livestock';

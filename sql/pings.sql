-- The one table every database in the experiment uses (plan sections 5 and 7).
CREATE TABLE IF NOT EXISTS pings (
  id     serial PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  source text
);

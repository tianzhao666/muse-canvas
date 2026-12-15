CREATE TABLE model_routes (
  modality text PRIMARY KEY,
  provider_id integer,
  model text NOT NULL DEFAULT '',
  updated_at integer NOT NULL
);

CREATE TABLE api_providers (
  id integer PRIMARY KEY AUTOINCREMENT,
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'openai',
  base_url text NOT NULL,
  api_key text NOT NULL DEFAULT '',
  text_model text NOT NULL DEFAULT '',
  image_model text NOT NULL DEFAULT '',
  video_model text NOT NULL DEFAULT '',
  audio_model text NOT NULL DEFAULT '',
  enabled integer NOT NULL DEFAULT 1,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE api_jobs (
  id integer PRIMARY KEY AUTOINCREMENT,
  provider_id integer NOT NULL,
  provider_name text NOT NULL DEFAULT '',
  model text NOT NULL DEFAULT '',
  modality text NOT NULL,
  node_id text NOT NULL,
  project_id integer NOT NULL DEFAULT 0,
  external_id text NOT NULL DEFAULT '',
  status_url text NOT NULL DEFAULT '',
  response_url text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending',
  error text,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);

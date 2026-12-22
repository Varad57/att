-- Run this in your Supabase project's SQL Editor before deploying.

create table if not exists public.sessions (
  id text primary key,
  secret text not null,
  started_at timestamptz not null default now(),
  ends_at timestamptz not null,
  minutes integer not null check (minutes > 0),
  lat double precision not null,
  lng double precision not null,
  radius double precision not null check (radius > 0),
  ended_early_at timestamptz null
);

create index if not exists idx_sessions_active
  on public.sessions (ends_at)
  where ended_early_at is null;

create table if not exists public.employees (
  id text primary key,
  name text not null,
  reg_token_hash text null,
  reg_token_expires_at timestamptz null,
  credential_id text unique null,
  public_key text null,
  counter bigint not null default 0,
  transports text[] null,
  registered_at timestamptz null,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists idx_employees_reg_token_hash
  on public.employees (reg_token_hash)
  where reg_token_hash is not null;

create table if not exists public.attendance (
  id bigint generated always as identity primary key,
  attendance_date date not null,
  attendance_time text not null,
  punch_type text not null check (punch_type in ('in-time', 'out-time', 'lunch-out-time', 'lunch-in-time')),
  name text not null,
  latitude double precision not null,
  longitude double precision not null,
  distance_m integer not null,
  accuracy_m integer not null,
  device_id text not null,
  employee_id text null references public.employees(id) on delete set null,
  session_id text not null references public.sessions(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- Migration helpers if upgrading an existing attendance table:
alter table public.attendance drop constraint if exists attendance_unique_device_per_day;
alter table public.attendance add column if not exists punch_type text not null default 'in-time';
alter table public.attendance add column if not exists employee_id text null references public.employees(id) on delete set null;

create index if not exists idx_attendance_date
  on public.attendance (attendance_date, id);

create index if not exists idx_attendance_date_device
  on public.attendance (attendance_date, device_id);

-- Enforce 1 punch per type per employee per day across all browsers/incognito:
create unique index if not exists idx_attendance_unique_employee_punch_per_day
  on public.attendance (attendance_date, employee_id, punch_type)
  where employee_id is not null;

-- Lock down direct client access; backend uses SUPABASE_SERVICE_ROLE_KEY.
alter table public.sessions enable row level security;
alter table public.employees enable row level security;
alter table public.attendance enable row level security;

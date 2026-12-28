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
  session_id text not null references public.sessions(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- Migration helpers if upgrading an existing attendance table:
alter table public.attendance drop constraint if exists attendance_unique_device_per_day;
alter table public.attendance add column if not exists punch_type text not null default 'in-time';

create index if not exists idx_attendance_date
  on public.attendance (attendance_date, id);

create index if not exists idx_attendance_date_device
  on public.attendance (attendance_date, device_id);

create table if not exists public.holidays (
  holiday_date date primary key,
  label text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.allowed_employees (
  name_key text primary key,
  display_name text not null,
  created_at timestamptz not null default now()
);

-- Lock down direct client access; backend uses SUPABASE_SERVICE_ROLE_KEY.
alter table public.sessions enable row level security;
alter table public.attendance enable row level security;
alter table public.holidays enable row level security;
alter table public.allowed_employees enable row level security;

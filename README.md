# QR Attendance System

A lightweight QR attendance system built with Node.js, Express, Supabase Postgres, ExcelJS, and vanilla HTML/CSS/JavaScript — ready to run locally or deploy on **Vercel + Supabase** (free tier).

## Features

- **One permanent employee link** (`/`) that employees bookmark once and reuse every day.
- **Rotating QR codes** every 30 seconds (HMAC-SHA256 tokens; current and previous slots accepted) so screenshots and old links expire quickly.
- **Automatic phone GPS capture** with configurable office coordinates, allowed radius (default 100 m), and maximum GPS accuracy (default 100 m).
- **One-per-device-per-day enforcement** via `localStorage` UUID, an `httpOnly` `SameSite=Strict` signed cookie, and a Postgres unique constraint on `(attendance_date, device_id)`.
- **On-demand Excel export** (`/api/admin/export`) built with `exceljs` (bold frozen header, autofilter, `TIMEZONE` formatting, and formula-injection escaping).
- **Admin dashboard** (`/admin.html`) to start/end sessions, override office coordinates or use current location, project the live QR, monitor check-ins every 5 seconds, and export `.xlsx` files.

---

## 1. Supabase Setup (Free Tier)

1. Create a free project at [supabase.com](https://supabase.com).
2. In your Supabase dashboard, open **SQL Editor**, paste the contents of [`supabase/schema.sql`](supabase/schema.sql), and run it.
   - This creates the `sessions` and `attendance` tables, adds the per-device-per-day unique constraint, and enables Row Level Security so public `anon` clients cannot read or write directly.
3. Go to **Project Settings → API** and copy:
   - **Project URL** → `SUPABASE_URL`
   - **service_role secret key** (keep this strictly server-side!) → `SUPABASE_SERVICE_ROLE_KEY`

---

## 2. Local Setup & Running

1. Install dependencies (Node.js 20+):
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` (or add the Supabase variables to your existing `.env`):
   ```bash
   cp .env.example .env
   ```
3. Edit `.env` and fill in the required values:
   - `ADMIN_PASSWORD` (your admin login password)
   - `APP_SECRET` (long random string for signing cookies; generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
4. Start locally:
   ```bash
   npm start
   ```
5. Run the automated test suite (runs offline with an in-memory Supabase mock):
   ```bash
   npm test
   ```

---

## 3. Deploy to Vercel (Free HTTPS for Phones!)

Deploying to Vercel automatically gives you **HTTPS**, which solves phone GPS permissions and gives employees **one permanent link** (`https://your-app.vercel.app/`).

1. Push this repo to GitHub (or deploy directly with `npx vercel`).
2. Import the project in **Vercel**:
   - **Framework Preset**: `Other`
   - **Build Command**: *(leave empty)*
   - **Output Directory**: `public` *(or leave default — Vercel automatically detects [`server.js`](server.js) as an Express app and serves `public/` statically)*
3. In Vercel **Project Settings → Environment Variables**, add:
   - `ADMIN_PASSWORD`
   - `APP_SECRET`
   - `SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `COMPANY_LAT`
   - `COMPANY_LNG`
   - `RADIUS_METERS` (`100`)
   - `SESSION_MINUTES` (`20`)
   - `QR_ROTATE_SECONDS` (`30`)
   - `MAX_ACCURACY_METERS` (`100`)
   - `TIMEZONE` (`Asia/Kolkata`)
   - *(Leave `PUBLIC_BASE_URL` empty on Vercel so it automatically uses your `https://*.vercel.app` or custom domain, or set it explicitly if you want a fixed domain.)*
4. Redeploy once so the environment variables take effect.
5. Open `https://your-app.vercel.app/admin.html`, log in, click **Copy employee link**, and share `https://your-app.vercel.app/` with employees.

---

## Environment Variables (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_PASSWORD` | *(required)* | Password for `/admin.html` login. Must be changed from the example value. |
| `APP_SECRET` | *(required)* | Long random secret used to HMAC-sign admin and device cookies. |
| `SUPABASE_URL` | *(required)* | Supabase project URL (`https://xxxx.supabase.co`). |
| `SUPABASE_SERVICE_ROLE_KEY` | *(required)* | Supabase `service_role` key (server-side only, never expose to clients). |
| `COMPANY_LAT` | `28.6139` | Default office latitude (can be overridden per session in admin UI). |
| `COMPANY_LNG` | `77.2090` | Default office longitude. |
| `RADIUS_METERS` | `100` | Default allowed distance from the office in meters. |
| `SESSION_MINUTES` | `20` | Default attendance session duration in minutes. |
| `QR_STATIC` | `true` | Keep a single permanent QR (`true`) that can be printed/displayed continuously; set to `false` to rotate every `QR_ROTATE_SECONDS`. |
| `QR_ROTATE_SECONDS` | `30` | How often the QR token rotates in seconds when `QR_STATIC=false`. |
| `MAX_ACCURACY_METERS` | `100` | Maximum phone GPS accuracy radius accepted. |
| `TIMEZONE` | `Asia/Kolkata` | IANA timezone used for dates, timestamps, and the daily duplicate check. |
| `PORT` | `3000` | HTTP port for local `npm start` (ignored on Vercel). |
| `PUBLIC_BASE_URL` | *(empty)* | Optional public origin embedded inside QR links. When empty, the request host is used. |

---

## Limitations

- **Browser-based device check**: One-mark-per-day is enforced via a `localStorage` device ID, an `httpOnly` signed cookie, and a Postgres unique constraint on `(attendance_date, device_id)`. Clearing `localStorage` alone will still be blocked by the cookie, but a determined person can bypass it using a different browser, a private/incognito window, or another phone.
- **GPS spoofing**: Location coordinates come from the phone's browser geolocation API and can be spoofed on rooted devices or with developer mock-location tools.
- **Public QR page**: Because `/` is public without authentication, anyone with the URL can view the QR image. The QR itself proves nothing about physical presence — the 100 m geolocation radius check is the primary control.
- **Serverless rate limiting**: In-memory rate limits in `express-rate-limit` apply per warm Vercel function instance rather than globally across instances.

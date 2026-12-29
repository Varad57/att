# QR Attendance System

A lightweight QR attendance system built with Node.js, Express, **MySQL 8 (`mysql2`)**, ExcelJS, and vanilla HTML/CSS/JavaScript — ready to run locally or host per client on **cPanel / your company server**.

## Features

- **One permanent employee link** (`/`) and static/rotating QR support (`QR_STATIC=true` by default).
- **Strict daily punch sequence** (`In Time` → `Lunch Out Time` → `Lunch In Time` → `Out Time`) enforced in both UI and MySQL transactions.
- **Admin-managed employee allowlist** matching employee names ignoring case sensitivity and spaces.
- **Automatic phone GPS capture** with configurable office coordinates, allowed radius (default 100 m), and maximum GPS accuracy (default 100 m).
- **Anti-duplicate enforcement** via `localStorage` device ID, signed `httpOnly` `SameSite=Strict` cookie, MySQL unique keys on `(attendance_date, device_id, punch_type)` and `(attendance_date, name_key, punch_type)`, plus daily employee name sequence rules.
- **Monthly holidays & payroll-ready Excel export** (`/api/admin/export`) with `Monthly Summary`, `Daily Log` (`>= 7.5 hrs` Full Day, `4–5 hrs` Half Day, 10:00 AM late calculation, 1 hr lunch window), `Holidays`, and type tabs.
- **Health check endpoint** (`GET /api/health`) verifying Express and MySQL connectivity.

---

## 1. MySQL 8 Setup

Create an empty database and MySQL user for the client (for example in cPanel **MySQL Databases** or local MySQL):

```sql
CREATE DATABASE attendance_clienta CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
```

Tables from [`sql/mysql-schema.sql`](sql/mysql-schema.sql) are created **automatically on startup** (`CREATE TABLE IF NOT EXISTS`). You can also import [`sql/mysql-schema.sql`](sql/mysql-schema.sql) manually in phpMyAdmin if preferred.

---

## 2. Local Setup & Running

1. Install dependencies (Node.js 20+):
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
3. Edit `.env` and set:
   - `ADMIN_PASSWORD`
   - `APP_SECRET` (generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)
   - Either `DATABASE_URL` (`mysql://user:pass@127.0.0.1:3306/dbname`) **or** `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`
4. Start locally:
   ```bash
   npm start
   ```
5. Run the automated test suite (runs offline with an in-memory MySQL mock):
   ```bash
   npm test
   ```

---

## 3. Deploy to cPanel / Company Server (Dedicated Instance per Client)

1. **Create Client Subdomain & HTTPS:**
   - Create `clienta.yourdomain.com` in cPanel and enable **AutoSSL / Let's Encrypt** + Force HTTPS redirect (**HTTPS is mandatory** for phone GPS).
2. **Create Client MySQL Database:**
   - In cPanel **MySQL Databases**, create a dedicated database and user, and grant **ALL PRIVILEGES**.
3. **Configure Node.js App in cPanel:**
   - Open **Setup Node.js App** → **Create Application**:
     - **Node.js version:** `20.x` (or `22.x`)
     - **Application mode:** `Production`
     - **Application root:** path to uploaded repo
     - **Application URL:** `clienta.yourdomain.com`
     - **Application startup file:** `server.js`
   - Add all environment variables from `.env.example` (with client-specific `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `ADMIN_PASSWORD`, `APP_SECRET`, `COMPANY_NAME`, `COMPANY_LAT`, `COMPANY_LNG`, `PUBLIC_BASE_URL=https://clienta.yourdomain.com`).
   - Click **Run NPM Install** and **Start App**.
4. **Verify:**
   - Visit `https://clienta.yourdomain.com/api/health` → should return `{"ok":true,"db":"ok",...}`.
   - Open `https://clienta.yourdomain.com/admin.html`, log in, configure office coordinates and allowed employee names.

---

## Environment Variables (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `ADMIN_PASSWORD` | *(required)* | Password for `/admin.html` login. Must be changed from the example value. |
| `APP_SECRET` | *(required)* | Long random secret used to HMAC-sign admin and device cookies. |
| `DATABASE_URL` | *(optional)* | Full MySQL connection URL (`mysql://user:pass@host:3306/db`). Overrides `DB_*` when set. |
| `DB_HOST` | `127.0.0.1` | MySQL host when `DATABASE_URL` is not set. |
| `DB_PORT` | `3306` | MySQL port when `DATABASE_URL` is not set. |
| `DB_USER` | *(required)* | MySQL username (unless `DATABASE_URL` is set). |
| `DB_PASSWORD` | *(empty allowed locally)* | MySQL password. Must be changed from the example placeholder. |
| `DB_NAME` | *(required)* | MySQL database name (unless `DATABASE_URL` is set). |
| `COMPANY_NAME` | `Daily Attendance` | Client display name returned in `/api/health`. |
| `COMPANY_LAT` | `28.6139` | Default office latitude (editable in `/admin.html`). |
| `COMPANY_LNG` | `77.2090` | Default office longitude. |
| `RADIUS_METERS` | `100` | Default allowed distance from the office in meters. |
| `SESSION_MINUTES` | `20` | Default attendance session duration in minutes. |
| `QR_STATIC` | `true` | Keep a single permanent QR (`true`) or rotate every `QR_ROTATE_SECONDS` (`false`). |
| `QR_ROTATE_SECONDS` | `30` | QR rotation interval in seconds when `QR_STATIC=false`. |
| `MAX_ACCURACY_METERS` | `100` | Maximum phone GPS accuracy radius accepted. |
| `MAX_DAILY_ATTENDANCE_PER_DEVICE` | `4` | Max sequential punches allowed per device per day. |
| `TIMEZONE` | `Asia/Kolkata` | IANA timezone used for dates, timestamps, and calculations. |
| `PORT` | `3000` | HTTP port for `npm start` (or injected by cPanel Passenger). |
| `PUBLIC_BASE_URL` | *(empty)* | Optional public origin embedded in QR links (e.g. `https://clienta.yourdomain.com`). |

---

## Limitations

- **Browser-based device check**: Enforced via `localStorage`, signed `httpOnly` cookies, MySQL unique constraints, and per-employee daily name rules. Clearing storage or switching browsers still respects the employee's daily sequence and registered name checks, though two devices cannot easily be distinguished if no PIN/device-binding is enabled.
- **GPS spoofing**: Location coordinates come from the phone's browser geolocation API and can be spoofed on rooted devices or with developer mock-location tools.
- **Public QR page**: Because `/` is public without authentication, anyone with the URL can view the QR image. The geolocation radius check is the primary physical-presence control.

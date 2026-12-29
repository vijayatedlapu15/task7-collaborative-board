# SketchSync — Collaborative Drawing Board (Itransition Task 7)

A real-time, multi-user collaborative drawing board built with **React + Vite**, **Node.js + Express + Socket.IO**, **PostgreSQL (Neon)**, and a retained-mode **HTML5 `<canvas>`** engine with **strict conflict-safe independent Undo/Redo**.

---

## Features

### Mandatory Requirements
- **No-auth Nickname Entry & Independent Identities:** Users enter any arbitrary nickname (duplicates allowed). Every browser tab receives its own server-generated 256-bit session token (`sessionStorage`), stored in PostgreSQL only as a SHA-256 `token_hash` mapped to a unique internal `sessionId` (`actor_id`).
- **Boards:** List available boards with real info (pages, items, online participants, last updated), create new boards, join existing boards via list or direct shareable URL (`/boards/:boardId`), persisted in PostgreSQL.
- **Real-time Collaboration:** Simultaneous drawing via Socket.IO with live remote cursors, ephemeral drawing/drag previews, atomic server persistence, gap-free per-board sequence numbers, and automatic delta/snapshot sync on reconnect.
- **Strict Independent Undo/Redo (Conflict-Safe):**
  - Ownership is tracked by server-verified `actor_id` — never nickname and never client-supplied IDs.
  - Every action has a meaningful title (`Add circle`, `Move rectangle`, `Resize circle`, `Recolor rectangle`, `Edit text`, `Draw stroke`, `Delete ...`).
  - **No silent skipping:** If the user's latest action conflicts with newer changes by another user, the server returns a `conflict` response, leaves the board completely unchanged, and does **not** move anything onto the redo stack.
  - **Disjoint property edits stay safe:** Moving `{x, y}` and recoloring `{fill}` do not conflict.
  - **Redo conflict checks:** Redoing an action also verifies it will not overwrite newer edits.
  - **Explicit recovery:** Users see a clear banner explaining why Undo/Redo was blocked and can either edit normally, coordinate with the collaborator, or explicitly click **Dismiss from my history** to mark only that conflicted entry `invalidated`.
- **Responsive Drawing Area:** Full-viewport (`100dvh`) HiDPI canvas with `ResizeObserver`, world-coordinate camera (zoom 25%–300%, pan via Hand tool / middle-click / `Space`+drag), and responsive desktop/tablet/mobile toolbars.

### Optional Features Included
- Multiple pages per board (`+ Add Page`, remove page with minimum-1 guard).
- Live miniature page previews rendered from real drawing objects.
- Real board preview thumbnails on the dashboard.
- Tools: Select/Move/Resize, Pan, Rectangle, Circle, Freehand Pen, Text, Eraser, Stroke & Fill colors, Stroke width.
- Export current page as JPEG.
- Combined real-time Activity History drawer showing all users' committed events.

---

## Project Structure

```text
Task7ByAG/
├── client/                  # React + Vite frontend (deploy to Vercel)
│   ├── vercel.json          # SPA rewrite so /boards/:id works on refresh
│   ├── .env.example
│   └── src/
│       ├── api.js
│       ├── config.js
│       ├── canvasMath.js
│       ├── styles.css
│       ├── App.jsx
│       └── components/
│           ├── NicknameScreen.jsx
│           ├── BoardsDashboard.jsx
│           ├── BoardWorkspace.jsx
│           ├── HistoryDrawer.jsx
│           └── MiniPreview.jsx
├── server/                  # Express + Socket.IO + PostgreSQL backend (deploy to Render)
│   ├── .env.example
│   ├── src/
│   │   ├── schema.sql
│   │   ├── config.js
│   │   ├── db.js
│   │   ├── initDb.js
│   │   ├── auth.js
│   │   ├── validation.js
│   │   ├── engine.js        # Atomic mutations & strict per-user Undo/Redo engine
│   │   ├── app.js           # REST API factory
│   │   ├── socket.js        # Socket.IO real-time layer
│   │   └── index.js
│   └── tests/
│       ├── helpers/pgliteDb.js
│       ├── engine.test.js
│       └── integration.test.js
├── render.yaml              # Render blueprint for backend service
└── package.json
```

---

## Local Development Setup

### 1. Install dependencies
```bash
npm run install:all
```

### 2. Configure environment variables
Copy the example env files:
- `server/.env.example` → `server/.env` (set your Neon `DATABASE_URL`)
- `client/.env.example` → `client/.env` (leave `VITE_API_URL=` empty for local Vite proxy)

### 3. Initialize the database (optional — server also runs schema idempotently on startup)
```bash
npm --prefix server run db:init
```

### 4. Run backend and frontend
In two terminals:
```bash
npm run dev:server   # http://localhost:4000
npm run dev:client   # http://localhost:5173
```

---

## Automated Tests

The test suite runs against **real in-process PostgreSQL (`@electric-sql/pglite`)** plus a live Express + Socket.IO server with multiple simulated clients:

```bash
npm test
```

What is covered:
- Duplicate nicknames with distinct internal IDs and hashed tokens (raw tokens never stored).
- Exact Task 7 scenario (A creates circle & rect, B moves rect, A presses Undo → strict conflict, board untouched, circle NOT silently undone, explicit dismissal recovery).
- Disjoint property edits (A moves, B recolors → A undo/redo preserves B's color).
- Same-property conflicts on both Undo and Redo.
- Modify-then-delete undo & delete blocking earlier move undo.
- Redo stack branching/invalidation isolated per user.
- Idempotent `clientOpId` retry protection.
- Simultaneous concurrent Undo serialization with gap-free sequence numbers.
- Multi-page creation, listing, preview data, and minimum-1 page guard.
- Full HTTP REST + Socket.IO collaboration, anti-impersonation rejection, invalid token rejection, and disconnect/reconnect delta sync.

---

## Production Build Verification

```bash
npm run build
```

Builds the optimized static bundle into `client/dist`.

---

## Deployment Guide (Neon + Render + Vercel)

### 1. PostgreSQL on Neon
1. Sign in at [neon.tech](https://neon.tech) and create a new project (free tier).
2. Copy the **Connection String** (make sure it includes `?sslmode=require`).

### 2. Backend on Render
1. Push this repository to GitHub (`.env` files are gitignored).
2. Sign in at [render.com](https://render.com) → **New** → **Blueprint** (or **Web Service** using `rootDir: server`).
3. Set environment variables:
   - `NODE_ENV` = `production`
   - `DATABASE_URL` = *(your Neon connection string)*
   - `DATABASE_SSL` = `true`
   - `CLIENT_ORIGINS` = `https://your-app.vercel.app` *(update after Vercel deploy)*
4. Verify backend independently:
   ```bash
   curl.exe https://your-render-backend.onrender.com/api/health
   ```
   Expected: `{"status":"ok","database":"connected",...}`

### 3. Frontend on Vercel
1. Sign in at [vercel.com](https://vercel.com) → **Add New Project** → import your GitHub repo.
2. Configure:
   - **Root Directory:** `client`
   - **Framework Preset:** `Vite`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
3. Add environment variable:
   - `VITE_API_URL` = `https://your-render-backend.onrender.com` *(no trailing slash)*
4. Deploy and copy your Vercel URL back into Render's `CLIENT_ORIGINS` env var, then redeploy Render once.

---

## Independent Backend Testing with `curl.exe`

```powershell
# Health check
curl.exe http://localhost:4000/api/health

# Create session
curl.exe -X POST http://localhost:4000/api/sessions `
  -H "Content-Type: application/json" `
  -d '{"nickname":"Alex"}'

# Create board (replace TOKEN)
curl.exe -X POST http://localhost:4000/api/boards `
  -H "Content-Type: application/json" `
  -H "Authorization: Bearer TOKEN" `
  -d '{"title":"API Test Board"}'
```

---

## Silent Demonstration Video Checklist (No Narration / No Audio)

Record with **microphone muted / audio disabled**:
1. Open two side-by-side browser tabs; enter the **same nickname** (e.g. `Alex`) in both tabs to show distinct session badges.
2. Show the board list, create a new board, and open it in the second tab via the board list or copied URL.
3. Draw simultaneously (rectangle, circle, freehand stroke, text, colors) and show live updates + cursors appearing immediately.
4. Demonstrate the **strict independent Undo/Redo conflict scenario**: Tab A creates circle & rectangle → Tab B moves rectangle → Tab A clicks Undo → conflict banner appears, rectangle stays moved, circle stays intact → Tab A explicitly clicks **Dismiss from my history** → Tab A undoes circle cleanly while Tab B's rectangle stays.
5. Demonstrate **multi-page boards** (Add Page, draw on Page 2, switch back and show live previews) and **Export JPEG**.
6. Open **Activity History** drawer showing all users' committed events with sequence numbers.
7. Close the tab, reopen the URL, enter a nickname, and confirm all persisted drawings and pages remain intact.

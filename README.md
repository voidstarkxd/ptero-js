# ptero-js — Pterodactyl Panel (Node.js + Java Edition)

A fast, lightweight, single-process **Node.js + TypeScript** edition of **Pterodactyl® Panel v1.15.2**. Designed for **Docker VPS hosts, Project IDX, non-systemd Linux containers, and low-spec servers** — with zero PHP, Nginx, or Redis required, plus optional **External Wings multi-node support**, **Public User Registration**, and a **Blueprint-style Extension & Theme Engine**.

> **Based on:** [Pterodactyl® Panel v1.15.2](https://pterodactyl.io) (MIT License · [github.com/pterodactyl/panel](https://github.com/pterodactyl/panel))  
> **Created by:** **Jishnu (JTG STUDIO 2026)** & **VoidStarkXD** · [YouTube](https://www.youtube.com/@JishnuTech69) · [Discord](https://discord.gg/VMFTDc3jDQ)

---

## Key Features

- **Single-Process Local Mode + Hybrid External Wings Multi-Node** — Runs local servers out of the box via `ServerProcessManager` (Node `#1`, zero Wings/Docker setup needed), while allowing admins to attach remote VPS nodes running official **Pterodactyl Wings** (`Admin -> Nodes`) with auto-generated `config.yml` and one-click copy.
- **Public User Registration with Admin Toggle & Turnstile** — Enable or disable public self-registration (`Admin -> Settings`) with rate-limiting, validation, duplicate protection, optional **Cloudflare Turnstile** verification, and a dynamic **"Create an account"** link on `/auth/login`.
- **Blueprint-Style Modular Extension & Theme Engine (`/extensions/<id>/`)** — Drop-in `manifest.json` extensions with automatic Express router mounting on boot, frontend JS/CSS injection in `wrapper.ejs`, one-click `.zip` / GitHub URL installer in `Admin -> Browser`, and 3 built-in extensions ready to toggle:
  - **NookTheme Dark UI** (`nooktheme-dark-ui`)
  - **Announcement Banner** (`announcement-banner`) with live Admin configuration UI
  - **Server Resource Stats Widget** (`server-stats-widget`)
- **Classic Pterodactyl v1.15.2 UI** — Preserves the familiar Client React Panel (Console, Files, Backups, Schedules, Startup, Users, Account) and AdminLTE Admin Panel.
- **Auto Java & Tuned Minecraft Performance** — Automatically manages Java **8, 11, 17, 21, 25, and 26**, applies **G1GC + fast-join network flags**, sets balanced `server.properties` defaults, and supports **Playit.gg** tunneling.
- **Unlimited Large File Uploads (`.part` Resumable)** — Uploads large files part-by-part without `413` size limits. Dropped connections keep `.part` files in File Manager so you can resume anytime from the `...` menu.
- **SQLite or MySQL/MariaDB** — Works out-of-the-box with zero-config SQLite or scales with MySQL 8+ / MariaDB 10.6+.

---

## Quick Start

Run the interactive installer on Linux, Docker VPS, or Project IDX:

```bash
git clone https://github.com/JishnuTheGamer/ptero-js
cd ptero-js
bash install.sh
```

The installer sets up **Node.js 22+**, **Temurin Java 21**, **PM2**, configures `.env` + database, creates your Admin user, and starts the panel (automatically choosing a free port when Port 80 is busy in Docker/IDX).

### Installer Shortcuts

| Command | Action |
|---|---|
| `bash install.sh` | Open interactive menu (`[0-7]`: Install, Update, Admin, Nodes/Wings, Extensions, Cloudflare PM2, Uninstall) |
| `bash install.sh nodes` | Open Node & Wings Manager (install/link official Wings or generate `config.yml`) |
| `bash install.sh extensions` | Manage Blueprint-style extensions & themes from CLI |
| `bash install.sh cloudflare` | Install `cloudflared` and manage Cloudflare Tunnel via PM2 (Quick or Token) |
| `bash install.sh status` | Show Panel, Node.js, Java, PM2, and Wings status |
| `bash install.sh start` / `stop` / `restart` | Control the background PM2 service |
| `bash install.sh version` | Display installed version |

### Manual / Development Run

```bash
npm install
cp .env.example .env
npx tsx scripts/cli.ts seed
npm run dev
```

### Building the React Frontend Bundle

Whenever you edit files under `frontend/original-pterodactyl-ui/resources/scripts/` (such as `RegisterContainer.tsx` or `LoginContainer.tsx`), rebuild and sync the production bundle:

```bash
cd frontend/original-pterodactyl-ui
npm install --legacy-peer-deps
NODE_OPTIONS="--openssl-legacy-provider" npm run build:production
cp -rf public/assets/* ../public/assets/
cd ../..
```

---

## CLI Commands

```bash
npx tsx scripts/cli.ts migrate                                  # Run DB migrations
npx tsx scripts/cli.ts seed                                     # Seed default nests, eggs, node & settings
npx tsx scripts/cli.ts create-admin <email> <user> <pass>       # Create or update admin user
npx tsx scripts/cli.ts nodes-list                               # List all local & external Wings nodes
npx tsx scripts/cli.ts node-add <name> <fqdn> [scheme] [port]   # Register an external Wings node & print config.yml
npx tsx scripts/cli.ts node-config <nodeId> [panelUrl]          # Print config.yml for a node
npx tsx scripts/cli.ts ext-list                                 # List installed modular extensions
npx tsx scripts/cli.ts ext-enable <id>                          # Enable an extension
npx tsx scripts/cli.ts ext-disable <id>                         # Disable an extension
npx tsx scripts/cli.ts ext-install-url <github-or-zip-url>      # Install extension from GitHub or .zip URL
npx tsx scripts/cli.ts ext-install-zip </path/to/ext.zip>       # Install extension from local .zip
npx tsx scripts/cli.ts ext-remove <id>                          # Remove a custom extension
npx tsx scripts/cli.ts java-check                               # List detected Java runtimes
npx tsx scripts/cli.ts java-install <8|11|17|21|25>             # Download Temurin Java runtime
npx tsx scripts/cli.ts db-backup                                # Export SQL database backup
npx tsx scripts/cli.ts db-restore <path-to-sql>                 # Restore database backup
```

---

## Project Structure

```text
├── backend/       # Express APIs, WebSocket console, Wings client, SQLite/MySQL DB, Java & file engine
├── extensions/    # Modular Blueprint-style extensions & themes (manifest.json + routers + assets)
├── frontend/      # Pterodactyl v1.15.2 React SPA & AdminLTE static assets
├── scripts/       # Admin, Node/Wings, Extension, DB, and Java CLI utilities
├── docs/          # Additional guides (MIGRATION.md, TESTING.md)
├── server.ts      # Main application entry point
└── install.sh     # Interactive Linux / Docker / Project IDX installer & manager
```

---

## License & Credits

- Licensed under the **[MIT License](LICENSE)**.
- Built on **[Pterodactyl® Panel v1.15.2](https://pterodactyl.io)** (MIT License · Copyright © 2015–2021 Dane Everitt and contributors).
- **Ptero-JS (Node.js + Java Edition)** originally created by **Jishnu (JTG STUDIO 2026)** — [YouTube](https://www.youtube.com/@JishnuTech69) · [Discord](https://discord.gg/VMFTDc3jDQ), upgraded with **VoidStarkXD**.

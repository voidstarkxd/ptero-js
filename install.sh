#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# ptero-js — Pterodactyl Panel v1.15.2 (Node.js + Java Edition)
# Based on Pterodactyl® Panel v1.15.2 (MIT License)
# Made by Jishnu & VoidStarkXD (JTG STUDIO 2026) • Docker/Lightweight VPS
# GitHub: https://github.com/JishnuTheGamer/ptero-js
# ==============================================================================

GITHUB_REPO_URL="${GITHUB_REPO_URL:-https://github.com/JishnuTheGamer/ptero-js}"
GITHUB_GIT_URL="${GITHUB_GIT_URL:-https://github.com/JishnuTheGamer/ptero-js.git}"
GITHUB_RAW_BASE="${GITHUB_RAW_BASE:-https://raw.githubusercontent.com/JishnuTheGamer/ptero-js}"

PANEL_VERSION="1.15.2"
PINNED_NODE_VERSION="22.20.0"
PM2_APP_NAME="ptero-js"
CF_PM2_APP_NAME="ptero-js-cloudflared"
WINGS_PM2_APP_NAME="ptero-js-wings"
LEGACY_SERVICE_NAME="pterodactyl-panel"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/ptero-js}"
WINGS_CONFIG_DIR="${WINGS_CONFIG_DIR:-/etc/pterodactyl}"
SCRIPT_SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -n "${APP_DIR:-}" ]]; then
    APP_DIR="${APP_DIR%/}"
elif [[ -f "${SCRIPT_SOURCE_DIR}/package.json" && -f "${SCRIPT_SOURCE_DIR}/server.ts" ]]; then
    APP_DIR="${SCRIPT_SOURCE_DIR}"
else
    APP_DIR="/opt/ptero-js"
fi

# ------------------------------------------------------------------------------
# Bold, High-Contrast Terminal Styling (Matching Jishnu's TUI Box Layout)
# ------------------------------------------------------------------------------
if [[ -t 1 && "${TERM:-dumb}" != "dumb" ]]; then
    C_RESET=$'\033[0m'
    C_BOLD=$'\033[1m'
    C_DIM=$'\033[2m'
    C_CYAN=$'\033[1;36m'
    C_BLUE=$'\033[1;34m'
    C_GREEN=$'\033[1;32m'
    C_YELLOW=$'\033[1;33m'
    C_RED=$'\033[1;31m'
    C_MAGENTA=$'\033[1;35m'
    C_WHITE=$'\033[1;37m'
else
    C_RESET="" C_BOLD="" C_DIM="" C_CYAN="" C_BLUE="" C_GREEN="" C_YELLOW="" C_RED="" C_MAGENTA="" C_WHITE=""
fi

BOX_WIDTH=70
BOX_BAR="$(printf '═%.0s' $(seq 1 "$BOX_WIDTH"))"

log()  { printf "%s[ptero-js]%s %s\n" "${C_CYAN}" "${C_RESET}" "$*"; }
ok()   { printf "%s[  OK  ]%s %s\n" "${C_GREEN}" "${C_RESET}" "$*"; }
warn() { printf "%s[ WARN ]%s %s\n" "${C_YELLOW}" "${C_RESET}" "$*" >&2; }
err()  { printf "%s[ERROR ]%s %s\n" "${C_RED}" "${C_RESET}" "$*" >&2; }
step() { printf "\n%s==> %s%s\n" "${C_BLUE}" "$*" "${C_RESET}"; }

pause_prompt() {
    if [[ -t 0 ]]; then
        printf "\n%sPress Enter to return to the menu...%s" "${C_DIM}" "${C_RESET}"
        read -r _
    fi
}

confirm_yes_no() {
    local prompt="$1"
    local default="${2:-y}"
    local answer=""
    local hint="[Y/n]"
    [[ "${default,,}" == "n" ]] && hint="[y/N]"
    read -r -p "${C_YELLOW}${prompt} ${hint}: ${C_RESET}" answer
    answer="${answer:-$default}"
    [[ "${answer,,}" =~ ^(y|yes)$ ]]
}

run_priv() {
    if [[ "$(id -u)" -eq 0 ]]; then
        "$@"
    elif command -v sudo >/dev/null 2>&1; then
        sudo "$@"
    else
        "$@"
    fi
}

require_priv_notice() {
    if [[ "$(id -u)" -ne 0 ]] && ! command -v sudo >/dev/null 2>&1; then
        warn "Running without root/sudo (container/Project IDX mode). Using local user-space runtimes."
        return 0
    fi
    return 0
}

# ------------------------------------------------------------------------------
# System, Container/IDX & Dependency Detection Helpers
# ------------------------------------------------------------------------------
detect_os() {
    OS_ID="linux"
    PRETTY_NAME="Linux"
    if [[ -f /etc/os-release ]]; then
        # shellcheck source=/dev/null
        source /etc/os-release
        OS_ID="${ID:-linux}"
        PRETTY_NAME="${PRETTY_NAME:-$OS_ID}"
    fi
    ARCH="$(uname -m)"
    case "$ARCH" in
        x86_64|amd64) NODE_ARCH="x64"; JAVA_ARCH="x64"; WINGS_ARCH="amd64" ;;
        aarch64|arm64) NODE_ARCH="arm64"; JAVA_ARCH="aarch64"; WINGS_ARCH="arm64" ;;
        *)
            err "Unsupported CPU architecture: $ARCH"
            return 1
            ;;
    esac
    return 0
}

is_systemd_active() {
    [[ -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1
}

is_port_busy() {
    local port="$1"
    if command -v ss >/dev/null 2>&1; then
        ss -tuln 2>/dev/null | grep -Eq "[:.]${port}[[:space:]]" && return 0
    elif command -v netstat >/dev/null 2>&1; then
        netstat -tuln 2>/dev/null | grep -Eq "[:.]${port}[[:space:]]" && return 0
    elif command -v lsof >/dev/null 2>&1; then
        lsof -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1 && return 0
    fi
    return 1
}

find_default_free_port() {
    # Prefer port 80 when root and free; fall back to 8080/3000 in non-root/IDX/Docker containers
    if [[ "$(id -u)" -eq 0 ]] && ! is_port_busy 80; then
        echo "80"
        return 0
    fi
    for candidate in 8080 3000 8443 8888; do
        if ! is_port_busy "$candidate"; then
            echo "$candidate"
            return 0
        fi
    done
    echo "8080"
}

find_node_bin() {
    local candidate=""
    if [[ -x "${APP_DIR}/runtime/node/bin/node" ]]; then
        candidate="${APP_DIR}/runtime/node/bin/node"
    elif command -v node >/dev/null 2>&1; then
        candidate="$(command -v node)"
    fi
    if [[ -n "$candidate" ]]; then
        local ver major
        ver="$("$candidate" -v 2>/dev/null || true)"
        major="$(printf '%s' "$ver" | sed -E 's/^v([0-9]+).*/\1/')"
        if [[ "$major" =~ ^[0-9]+$ && "$major" -ge 22 ]]; then
            echo "$candidate"
            return 0
        fi
    fi
    return 1
}

find_java_bin() {
    local candidate=""
    for p in \
        "${APP_DIR}/runtime/java/temurin-21/bin/java" \
        "${APP_DIR}/runtime/java/temurin-25/bin/java" \
        "${APP_DIR}/runtime/java/temurin-17/bin/java" \
        "$(command -v java 2>/dev/null || true)"; do
        if [[ -n "$p" && -x "$p" ]]; then
            candidate="$p"
            break
        fi
    done
    if [[ -n "$candidate" ]]; then
        echo "$candidate"
        return 0
    fi
    return 1
}

find_pm2_bin() {
    if command -v pm2 >/dev/null 2>&1; then
        command -v pm2
        return 0
    fi
    if [[ -x "${APP_DIR}/runtime/node/bin/pm2" ]]; then
        echo "${APP_DIR}/runtime/node/bin/pm2"
        return 0
    fi
    if [[ -x "${HOME}/.npm-global/bin/pm2" ]]; then
        echo "${HOME}/.npm-global/bin/pm2"
        return 0
    fi
    return 1
}

find_tsx_bin() {
    if [[ -x "${APP_DIR}/node_modules/.bin/tsx" ]]; then
        echo "${APP_DIR}/node_modules/.bin/tsx"
        return 0
    fi
    if command -v tsx >/dev/null 2>&1; then
        command -v tsx
        return 0
    fi
    return 1
}

find_cloudflared_bin() {
    if [[ -x "${APP_DIR}/runtime/bin/cloudflared" ]]; then
        echo "${APP_DIR}/runtime/bin/cloudflared"
        return 0
    fi
    if command -v cloudflared >/dev/null 2>&1; then
        command -v cloudflared
        return 0
    fi
    return 1
}

find_wings_bin() {
    if [[ -x "/usr/local/bin/wings" ]]; then
        echo "/usr/local/bin/wings"
        return 0
    fi
    if [[ -x "${APP_DIR}/runtime/bin/wings" ]]; then
        echo "${APP_DIR}/runtime/bin/wings"
        return 0
    fi
    if command -v wings >/dev/null 2>&1; then
        command -v wings
        return 0
    fi
    return 1
}

export_runtime_path() {
    if [[ -d "${APP_DIR}/runtime/node/bin" ]]; then
        export PATH="${APP_DIR}/runtime/node/bin:${PATH}"
    fi
    if [[ -d "${APP_DIR}/runtime/bin" ]]; then
        export PATH="${APP_DIR}/runtime/bin:${PATH}"
    fi
    if [[ -d "${HOME}/.npm-global/bin" ]]; then
        export PATH="${HOME}/.npm-global/bin:${PATH}"
    fi
    if [[ -d "${APP_DIR}/node_modules/.bin" ]]; then
        export PATH="${APP_DIR}/node_modules/.bin:${PATH}"
    fi
}

get_env_port() {
    local env_file="${APP_DIR}/.env"
    local p=""
    if [[ -f "$env_file" ]]; then
        p="$(grep -E '^PORT=' "$env_file" 2>/dev/null | head -n1 | cut -d= -f2 | tr -d '"' | tr -d "'" || true)"
    fi
    echo "${p:-80}"
}

get_env_db_type() {
    local env_file="${APP_DIR}/.env"
    local db_conn=""
    if [[ -f "$env_file" ]]; then
        db_conn="$(grep -E '^DB_CONNECTION=' "$env_file" 2>/dev/null | head -n1 | cut -d= -f2 | tr -d '"' | tr -d "'" || true)"
    fi
    echo "${db_conn:-sqlite}"
}

get_local_version() {
    local ver="$PANEL_VERSION"
    if [[ -f "${APP_DIR}/package.json" ]]; then
        local pkg_ver
        pkg_ver="$(sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' "${APP_DIR}/package.json" | head -n1)"
        [[ -n "$pkg_ver" ]] && ver="$pkg_ver"
    fi
    echo "$ver"
}

get_pm2_status_label() {
    local app_name="${1:-$PM2_APP_NAME}"
    local pm2_bin
    pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
    if [[ -z "$pm2_bin" ]]; then
        echo "not running"
        return 0
    fi
    local raw
    raw="$("$pm2_bin" jlist 2>/dev/null || true)"
    local node_bin=""
    node_bin="$(find_node_bin 2>/dev/null || command -v node 2>/dev/null || true)"
    if [[ -n "$node_bin" && -n "$raw" ]]; then
        "$node_bin" -e '
            const raw = process.argv[1] || "";
            const app = process.argv[2] || "";
            const idx = raw.indexOf("[");
            if (idx === -1) { console.log("not registered"); process.exit(0); }
            try {
                const list = JSON.parse(raw.slice(idx));
                const proc = Array.isArray(list) ? list.find((p) => p && p.name === app) : null;
                if (!proc) console.log("not registered");
                else if (proc.pm2_env && proc.pm2_env.status === "online") console.log("online");
                else console.log((proc.pm2_env && proc.pm2_env.status) || "stopped");
            } catch {
                console.log("not registered");
            }
        ' "$raw" "$app_name" 2>/dev/null && return 0
    fi
    if printf '%s' "$raw" | grep -q "\"name\":\"${app_name}\""; then
        if printf '%s' "$raw" | sed -E 's/\},\{"pid"/\n{"pid"/g' | grep -F "\"name\":\"${app_name}\"" | grep -q '"status":"online"'; then
            echo "online"
        else
            echo "stopped"
        fi
    else
        echo "not registered"
    fi
}

get_wings_status_label() {
    local wbin
    wbin="$(find_wings_bin 2>/dev/null || true)"
    if [[ -z "$wbin" ]]; then
        echo "not installed"
        return 0
    fi
    if is_systemd_active && systemctl is-active --quiet wings 2>/dev/null; then
        echo "running (systemd)"
        return 0
    fi
    local pm2_w
    pm2_w="$(get_pm2_status_label "$WINGS_PM2_APP_NAME")"
    if [[ "$pm2_w" == "online" ]]; then
        echo "running (pm2)"
        return 0
    fi
    if pgrep -x wings >/dev/null 2>&1; then
        echo "running"
        return 0
    fi
    echo "stopped"
}

# ------------------------------------------------------------------------------
# VPS Requirement Provisioners (Auto-Check & Auto-Install)
# ------------------------------------------------------------------------------
install_system_packages() {
    local missing=()
    command -v curl >/dev/null 2>&1 || missing+=(curl)
    command -v tar >/dev/null 2>&1 || missing+=(tar)
    command -v unzip >/dev/null 2>&1 || missing+=(unzip)
    command -v openssl >/dev/null 2>&1 || missing+=(openssl)
    command -v git >/dev/null 2>&1 || missing+=(git)

    if [[ ${#missing[@]} -eq 0 ]]; then
        ok "Base OS tools present (curl, tar, unzip, openssl, git)."
        return 0
    fi

    if [[ "$(id -u)" -ne 0 ]] && ! command -v sudo >/dev/null 2>&1; then
        warn "Missing OS tools (${missing[*]}) and no root/sudo available. Continuing with available user-space tools."
        return 0
    fi

    log "Installing missing OS tools: ${missing[*]}..."
    if command -v apt-get >/dev/null 2>&1; then
        export DEBIAN_FRONTEND=noninteractive
        run_priv apt-get update -qq
        run_priv apt-get install -y -qq curl ca-certificates tar xz-utils unzip openssl git procps
    elif command -v dnf >/dev/null 2>&1; then
        run_priv dnf install -y -q curl ca-certificates tar xz unzip openssl git procps-ng
    elif command -v yum >/dev/null 2>&1; then
        run_priv yum install -y -q curl ca-certificates tar xz unzip openssl git procps-ng
    elif command -v apk >/dev/null 2>&1; then
        run_priv apk add --no-cache bash curl ca-certificates tar xz unzip openssl git procps
    else
        warn "Unsupported package manager. Please ensure these tools are installed: ${missing[*]}"
    fi
    ok "Base OS tools ready."
}

ensure_node_runtime() {
    local existing_node=""
    existing_node="$(find_node_bin 2>/dev/null || true)"
    if [[ -n "$existing_node" ]]; then
        ok "Node.js requirement satisfied: $("$existing_node" -v) (${existing_node})"
        mkdir -p "${APP_DIR}/runtime/node/bin"
        if [[ "$existing_node" != "${APP_DIR}/runtime/node/bin/node" ]]; then
            ln -sf "$existing_node" "${APP_DIR}/runtime/node/bin/node"
            local npm_path
            npm_path="$(dirname "$existing_node")/npm"
            [[ -x "$npm_path" ]] && ln -sf "$npm_path" "${APP_DIR}/runtime/node/bin/npm"
        fi
        export_runtime_path
        return 0
    fi

    detect_os
    local target_dir="${APP_DIR}/runtime/node"
    local tarball="node-v${PINNED_NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
    local url="https://nodejs.org/dist/v${PINNED_NODE_VERSION}/${tarball}"
    local tmp_tar="/tmp/${tarball}"

    log "Node.js >= 22 not found. Installing Node.js v${PINNED_NODE_VERSION} LTS..."
    curl -fsSL "$url" -o "$tmp_tar"
    mkdir -p "$target_dir"
    tar -xJf "$tmp_tar" -C "$target_dir" --strip-components=1
    rm -f "$tmp_tar"

    if ! command -v node >/dev/null 2>&1 && { [[ "$(id -u)" -eq 0 ]] || command -v sudo >/dev/null 2>&1; }; then
        run_priv ln -sf "${target_dir}/bin/node" /usr/local/bin/node 2>/dev/null || true
        run_priv ln -sf "${target_dir}/bin/npm" /usr/local/bin/npm 2>/dev/null || true
        run_priv ln -sf "${target_dir}/bin/npx" /usr/local/bin/npx 2>/dev/null || true
    fi

    export_runtime_path
    ok "Installed Node.js $("${target_dir}/bin/node" -v) into ${target_dir}"
}

ensure_java_runtime() {
    local existing_java=""
    existing_java="$(find_java_bin 2>/dev/null || true)"
    if [[ -n "$existing_java" ]]; then
        local jver
        jver="$("$existing_java" -version 2>&1 | head -n1 || true)"
        ok "Java requirement satisfied: ${jver} (${existing_java})"
        return 0
    fi

    detect_os
    local java_root="${APP_DIR}/runtime/java"
    local dest="${java_root}/temurin-21"
    local url="https://api.adoptium.net/v3/binary/latest/21/ga/linux/${JAVA_ARCH}/jre/hotspot/normal/eclipse"
    local tmp_tgz="/tmp/temurin-21.tar.gz"

    log "Java runtime not found. Installing Eclipse Temurin JRE 21..."
    mkdir -p "$dest"
    if curl -fsSL -L "$url" -o "$tmp_tgz"; then
        tar -xzf "$tmp_tgz" -C "$dest" --strip-components=1
        rm -f "$tmp_tgz"
        chmod +x "${dest}/bin/java"
        ok "Installed Java 21: $("${dest}/bin/java" -version 2>&1 | head -n1)"
    else
        rm -f "$tmp_tgz"
        err "Failed to download Eclipse Temurin JRE 21 automatically."
        return 1
    fi
}

ensure_pm2() {
    export_runtime_path
    local pm2_bin=""
    pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
    if [[ -n "$pm2_bin" ]]; then
        ok "PM2 requirement satisfied: v$("$pm2_bin" -v 2>/dev/null || echo 'installed') (${pm2_bin})"
        return 0
    fi

    log "PM2 not found. Installing PM2 process manager..."
    if [[ -x "${APP_DIR}/runtime/node/bin/npm" && ! -w /usr/local/lib/node_modules && "$(id -u)" -ne 0 ]]; then
        "${APP_DIR}/runtime/node/bin/npm" install -g pm2
    elif [[ "$(id -u)" -ne 0 ]] && ! command -v sudo >/dev/null 2>&1; then
        mkdir -p "${HOME}/.npm-global"
        npm config set prefix "${HOME}/.npm-global"
        npm install -g pm2
    else
        run_priv npm install -g pm2
    fi

    if [[ -x "${APP_DIR}/runtime/node/bin/pm2" && ! -x /usr/local/bin/pm2 ]] && [[ "$(id -u)" -eq 0 ]]; then
        ln -sf "${APP_DIR}/runtime/node/bin/pm2" /usr/local/bin/pm2 2>/dev/null || true
    fi

    export_runtime_path
    pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
    if [[ -z "$pm2_bin" ]]; then
        err "PM2 installation completed but 'pm2' binary was not found on PATH."
        return 1
    fi
    ok "Installed PM2 v$("$pm2_bin" -v 2>/dev/null || echo 'latest')"
}

ensure_cloudflared_bin() {
    export_runtime_path
    local cf_bin=""
    cf_bin="$(find_cloudflared_bin 2>/dev/null || true)"
    if [[ -n "$cf_bin" ]]; then
        ok "cloudflared ready: $("$cf_bin" --version 2>/dev/null | head -n1 || echo "$cf_bin")"
        return 0
    fi

    local raw_arch cf_arch
    raw_arch="$(uname -m)"
    case "$raw_arch" in
        x86_64|amd64) cf_arch="amd64" ;;
        aarch64|arm64) cf_arch="arm64" ;;
        armv7l|armhf) cf_arch="arm" ;;
        *)
            err "Unsupported architecture for cloudflared: ${raw_arch}"
            return 1
            ;;
    esac

    local dl_url="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cf_arch}"
    local tmp_cf="/tmp/cloudflared-${cf_arch}"
    log "Downloading official cloudflared (${cf_arch})..."
    curl -fsSL -L "$dl_url" -o "$tmp_cf"
    chmod +x "$tmp_cf"

    if [[ "$(id -u)" -eq 0 ]] || command -v sudo >/dev/null 2>&1; then
        run_priv mkdir -p /usr/local/bin
        run_priv mv -f "$tmp_cf" /usr/local/bin/cloudflared
        run_priv chmod +x /usr/local/bin/cloudflared
        cf_bin="/usr/local/bin/cloudflared"
    else
        mkdir -p "${APP_DIR}/runtime/bin"
        mv -f "$tmp_cf" "${APP_DIR}/runtime/bin/cloudflared"
        chmod +x "${APP_DIR}/runtime/bin/cloudflared"
        cf_bin="${APP_DIR}/runtime/bin/cloudflared"
    fi

    export_runtime_path
    ok "Installed cloudflared: $("$cf_bin" --version 2>/dev/null | head -n1 || echo "$cf_bin")"
}

ensure_project_files() {
    if [[ -f "${APP_DIR}/package.json" && -f "${APP_DIR}/server.ts" ]]; then
        mkdir -p "${APP_DIR}/storage/servers" "${APP_DIR}/storage/backups" "${APP_DIR}/storage/logs" "${APP_DIR}/runtime/java" "${APP_DIR}/runtime/node" "${APP_DIR}/extensions"
        return 0
    fi

    if [[ -f "${SCRIPT_SOURCE_DIR}/package.json" && -f "${SCRIPT_SOURCE_DIR}/server.ts" && "${SCRIPT_SOURCE_DIR}" != "${APP_DIR}" ]]; then
        log "Copying local cloned project files into ${APP_DIR}..."
        mkdir -p "$APP_DIR"
        tar -cf - \
            --exclude=node_modules \
            --exclude=storage/database.sqlite \
            --exclude=.env \
            -C "$SCRIPT_SOURCE_DIR" . | tar -xf - -C "$APP_DIR"
    else
        log "Cloning ${GITHUB_REPO_URL} into ${APP_DIR}..."
        mkdir -p "$(dirname "$APP_DIR")"
        git clone "$GITHUB_GIT_URL" "$APP_DIR"
    fi
    mkdir -p "${APP_DIR}/storage/servers" "${APP_DIR}/storage/backups" "${APP_DIR}/storage/logs" "${APP_DIR}/runtime/java" "${APP_DIR}/runtime/node" "${APP_DIR}/extensions"
}

# ------------------------------------------------------------------------------
# Environment, Dependencies, Frontend Build, Migration & PM2 Startup
# ------------------------------------------------------------------------------
set_env_var() {
    local file="$1"
    local key="$2"
    local val="$3"
    if grep -qE "^${key}=" "$file"; then
        sed -i "s|^${key}=.*|${key}=${val}|" "$file"
    else
        printf '%s=%s\n' "$key" "$val" >> "$file"
    fi
}

configure_sqlite_env() {
    local port="$1"
    local env_file="${APP_DIR}/.env"
    local java_bin=""
    java_bin="$(find_java_bin 2>/dev/null || true)"

    if [[ ! -f "$env_file" ]]; then
        cp "${APP_DIR}/.env.example" "$env_file"
        local app_key jwt_secret
        app_key="$(openssl rand -hex 32)"
        jwt_secret="$(openssl rand -hex 32)"
        set_env_var "$env_file" "APP_KEY" "\"${app_key}\""
        set_env_var "$env_file" "JWT_SECRET" "\"${jwt_secret}\""
    fi

    set_env_var "$env_file" "NODE_ENV" "production"
    set_env_var "$env_file" "PORT" "${port}"
    set_env_var "$env_file" "APP_URL" "\"http://localhost:${port}\""
    if ! grep -qE '^DB_CONNECTION=' "$env_file"; then
        set_env_var "$env_file" "DB_CONNECTION" "sqlite"
    fi
    set_env_var "$env_file" "ALLOW_SQLITE_DEV_FALLBACK" "true"
    set_env_var "$env_file" "SQLITE_PATH" "./storage/database.sqlite"
    if [[ -n "$java_bin" ]]; then
        set_env_var "$env_file" "DEFAULT_JAVA_PATH" "${java_bin}"
    fi
    chmod 600 "$env_file"
    ok "Configured .env (Port: ${port}, DB: $(get_env_db_type))."
}

install_npm_deps() {
    export_runtime_path
    cd "$APP_DIR"
    log "Installing backend Node.js dependencies..."
    npm install --omit=dev
    ok "Backend dependencies installed."
}

build_frontend_if_needed() {
    local force_build="${1:-false}"
    local ui_dir="${APP_DIR}/frontend/original-pterodactyl-ui"
    local manifest_file="${APP_DIR}/frontend/public/assets/manifest.json"

    if [[ ! -f "${ui_dir}/package.json" ]]; then
        return 0
    fi

    if [[ "$force_build" != "true" && -f "$manifest_file" ]]; then
        ok "Compiled frontend bundle detected (${manifest_file})."
        return 0
    fi

    export_runtime_path
    log "Building React frontend bundle (RegisterContainer + Turnstile + Pterodactyl UI)..."
    cd "$ui_dir"
    if [[ ! -d "${ui_dir}/node_modules" ]]; then
        if command -v yarn >/dev/null 2>&1; then
            yarn install --frozen-lockfile || yarn install
        else
            npm install --legacy-peer-deps
        fi
    fi
    NODE_OPTIONS="--openssl-legacy-provider" npm run build:production || {
        warn "Frontend build failed (likely low RAM on container); keeping existing prebuilt assets in frontend/public/assets."
        cd "$APP_DIR"
        return 0
    }
    if [[ -d "${ui_dir}/public/assets" ]]; then
        mkdir -p "${APP_DIR}/frontend/public/assets"
        cp -rf "${ui_dir}/public/assets/." "${APP_DIR}/frontend/public/assets/"
        ok "Frontend bundle compiled and synced to frontend/public/assets."
    fi
    cd "$APP_DIR"
}

allow_privileged_port_if_needed() {
    local port="$1"
    if [[ "$port" -lt 1024 && "$(id -u)" -ne 0 ]]; then
        local node_bin
        node_bin="$(readlink -f "$(find_node_bin)")"
        if command -v setcap >/dev/null 2>&1 && command -v sudo >/dev/null 2>&1; then
            log "Granting cap_net_bind_service to Node.js for port ${port}..."
            sudo setcap 'cap_net_bind_service=+ep' "$node_bin" || warn "Could not setcap on ${node_bin}; port ${port} may require root."
        else
            warn "Port ${port} is < 1024 and you are not root. Consider using a port >= 1024 (e.g. 8080) in Docker/Project IDX."
        fi
    fi
}

start_panel_pm2() {
    local port="$1"
    export_runtime_path
    cd "$APP_DIR"
    local pm2_bin tsx_bin node_bin
    pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
    tsx_bin="$(find_tsx_bin)"
    node_bin="$(find_node_bin)"

    allow_privileged_port_if_needed "$port"

    if [[ -n "$pm2_bin" ]]; then
        "$pm2_bin" delete "$PM2_APP_NAME" >/dev/null 2>&1 || true
        "$pm2_bin" start "$tsx_bin" \
            --interpreter "$node_bin" \
            --name "$PM2_APP_NAME" \
            --cwd "$APP_DIR" \
            -- server.ts
        "$pm2_bin" save >/dev/null 2>&1 || true

        if is_systemd_active; then
            "$pm2_bin" startup systemd -u "$(whoami)" --hp "$HOME" >/dev/null 2>&1 || true
            "$pm2_bin" save >/dev/null 2>&1 || true
        fi
        ok "Started PM2 process '${PM2_APP_NAME}' (Port ${port})."
    else
        # Pure background fallback if PM2 is unavailable in restricted containers
        warn "PM2 not found; starting ptero-js as a background daemon (nohup)."
        mkdir -p "${APP_DIR}/storage/logs"
        nohup "$node_bin" "$tsx_bin" "${APP_DIR}/server.ts" >"${APP_DIR}/storage/logs/panel.log" 2>&1 &
        echo $! > "${APP_DIR}/storage/panel.pid"
        ok "Started background daemon (PID $(cat "${APP_DIR}/storage/panel.pid"))."
    fi
}

verify_panel() {
    local port="${1:-$(get_env_port)}"
    log "Waiting for panel health check on port ${port}..."
    for _ in $(seq 1 20); do
        if curl -fsS "http://127.0.0.1:${port}/healthz" >/dev/null 2>&1; then
            ok "Panel is online and verified at http://127.0.0.1:${port}"
            return 0
        fi
        sleep 1
    done
    warn "Panel did not answer /healthz within 20s. Inspect logs with: pm2 logs ${PM2_APP_NAME}"
    return 1
}

# ------------------------------------------------------------------------------
# Interactive Input Prompts
# ------------------------------------------------------------------------------
prompt_port() {
    local var_name="$1"
    local default_port="${2:-$(find_default_free_port)}"
    local input=""
    if [[ "$default_port" != "80" ]]; then
        warn "Port 80 is busy or requires root (Docker/IDX detected). Recommending free port ${default_port}."
    fi
    while true; do
        read -r -p "${C_WHITE}Panel Port${C_RESET} ${C_DIM}[default: ${default_port}]${C_RESET}: " input
        input="${input:-$default_port}"
        if [[ "$input" =~ ^[0-9]+$ ]] && (( input >= 1 && input <= 65535 )); then
            if is_port_busy "$input"; then
                warn "Port ${input} appears to be in use."
                if ! confirm_yes_no "Use port ${input} anyway?" "n"; then
                    continue
                fi
            fi
            printf -v "$var_name" '%s' "$input"
            return 0
        fi
        err "Invalid port. Enter a number between 1 and 65535."
    done
}

prompt_admin_credentials() {
    local email="" username="" pass1="" pass2=""
    while true; do
        read -r -p "${C_WHITE}Admin Email${C_RESET}: " email
        if [[ "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; then
            break
        fi
        err "Enter a valid email address (example: admin@example.com)."
    done

    while true; do
        read -r -p "${C_WHITE}Admin Username${C_RESET}: " username
        if [[ "$username" =~ ^[a-zA-Z0-9_.-]{2,32}$ ]]; then
            break
        fi
        err "Username must be 2-32 characters (letters, numbers, _, ., -)."
    done

    while true; do
        read -r -s -p "${C_WHITE}Admin Password${C_RESET} ${C_DIM}(min 8 chars)${C_RESET}: " pass1
        printf "\n"
        if [[ ${#pass1} -lt 8 ]]; then
            err "Password must be at least 8 characters."
            continue
        fi
        read -r -s -p "${C_WHITE}Confirm Password${C_RESET}: " pass2
        printf "\n"
        if [[ "$pass1" != "$pass2" ]]; then
            err "Passwords do not match. Please try again."
            continue
        fi
        break
    done

    INPUT_ADMIN_EMAIL="$email"
    INPUT_ADMIN_USERNAME="$username"
    INPUT_ADMIN_PASSWORD="$pass1"
}

# ------------------------------------------------------------------------------
# Menu Option 1: Panel Install
# ------------------------------------------------------------------------------
action_install() {
    clear_screen_safe
    print_section_header "1) PANEL INSTALL — ptero-js v${PANEL_VERSION} Setup Wizard"

    local default_port
    default_port="$(find_default_free_port)"
    local panel_port=""
    prompt_port panel_port "$default_port"
    prompt_admin_credentials

    local rebuild_fe="false"
    if confirm_yes_no "Build React frontend bundle from source during install? (Needs ~1.5GB RAM)" "n"; then
        rebuild_fe="true"
    fi

    printf "\n%s╔%s╗%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  ${C_WHITE}Installation Summary${C_RESET}"
    printf "%s╠%s╣%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  Directory    : ${APP_DIR}"
    print_ansi_box_line "  Panel Port   : ${panel_port}"
    print_ansi_box_line "  Database     : SQLite (Zero-Config; MySQL supported via .env)"
    print_ansi_box_line "  Process Mgr  : PM2 (${PM2_APP_NAME}) + Non-Systemd / IDX Safe"
    print_ansi_box_line "  Admin User   : ${INPUT_ADMIN_USERNAME} (${INPUT_ADMIN_EMAIL})"
    print_ansi_box_line "  Auto-Check   : OS Tools, Node.js >=22, Temurin Java 21, PM2"
    printf "%s╚%s╝%s\n\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"

    if ! confirm_yes_no "Do you want to continue?" "y"; then
        warn "Installation cancelled by user."
        return 0
    fi

    step "[1/8] Detecting OS & Installing Base Requirements"
    detect_os
    install_system_packages

    step "[2/8] Checking Project Directory"
    ensure_project_files

    step "[3/8] Checking & Installing Node.js (>= 22 LTS)"
    ensure_node_runtime

    step "[4/8] Checking & Installing Java Runtime (Temurin 21)"
    ensure_java_runtime

    step "[5/8] Checking & Installing PM2"
    ensure_pm2

    step "[6/8] Configuring Environment & Installing Dependencies"
    configure_sqlite_env "$panel_port"
    install_npm_deps

    step "[7/8] Building Frontend & Running Migrations/Seeders"
    build_frontend_if_needed "$rebuild_fe"
    local tsx_bin
    tsx_bin="$(find_tsx_bin)"
    cd "$APP_DIR"
    "$tsx_bin" scripts/cli.ts seed
    "$tsx_bin" scripts/cli.ts create-admin "$INPUT_ADMIN_EMAIL" "$INPUT_ADMIN_USERNAME" "$INPUT_ADMIN_PASSWORD"
    ok "Administrator account '${INPUT_ADMIN_USERNAME}' is ready."

    step "[8/8] Starting Panel with PM2 & Verifying"
    start_panel_pm2 "$panel_port"
    verify_panel "$panel_port" || true

    local ip_addr
    ip_addr="$(curl -fsS --max-time 3 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}' || echo '127.0.0.1')"
    printf "\n%s╔%s╗%s\n" "${C_GREEN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  ${C_WHITE}ptero-js Installation Complete!${C_RESET}"
    printf "%s╠%s╣%s\n" "${C_GREEN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  Panel URL    : http://${ip_addr}:${panel_port}"
    print_ansi_box_line "  Admin Login  : ${INPUT_ADMIN_USERNAME} / ${INPUT_ADMIN_EMAIL}"
    print_ansi_box_line "  PM2 Logs     : pm2 logs ${PM2_APP_NAME}"
    printf "%s╚%s╝%s\n" "${C_GREEN}" "${BOX_BAR}" "${C_RESET}"
}

# ------------------------------------------------------------------------------
# Menu Option 2: Update Panel from GitHub
# ------------------------------------------------------------------------------
action_update() {
    clear_screen_safe
    print_section_header "2) UPDATE PANEL — GitHub (${GITHUB_REPO_URL})"

    if [[ ! -d "$APP_DIR" || ! -f "${APP_DIR}/package.json" ]]; then
        err "No installation found at ${APP_DIR}. Run Option 1 (Panel Install) first."
        return 1
    fi

    cd "$APP_DIR"
    export_runtime_path
    install_system_packages

    local local_ver remote_ver branch="main" local_sha="N/A" remote_sha="N/A"
    local_ver="$(get_local_version)"

    if [[ -d "${APP_DIR}/.git" ]]; then
        local detected_branch
        detected_branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo 'main')"
        [[ -n "$detected_branch" && "$detected_branch" != "HEAD" ]] && branch="$detected_branch"
        local_sha="$(git rev-parse --short HEAD 2>/dev/null || echo 'N/A')"
        if ! git remote get-url origin >/dev/null 2>&1; then
            git remote add origin "$GITHUB_GIT_URL"
        fi
        log "Checking GitHub (${GITHUB_REPO_URL}) branch '${branch}'..."
        git fetch origin "$branch" --quiet 2>/dev/null || true
        remote_sha="$(git rev-parse --short "origin/${branch}" 2>/dev/null || echo 'N/A')"
    fi

    remote_ver="$(curl -fsSL --max-time 6 "${GITHUB_RAW_BASE}/${branch}/package.json" 2>/dev/null | sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' | head -n1 || true)"
    if [[ -z "$remote_ver" && "$branch" != "main" ]]; then
        branch="main"
        remote_ver="$(curl -fsSL --max-time 6 "${GITHUB_RAW_BASE}/main/package.json" 2>/dev/null | sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' | head -n1 || true)"
    fi
    remote_ver="${remote_ver:-unknown}"

    printf "\n%s╔%s╗%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  ${C_WHITE}GitHub Update Check${C_RESET}"
    printf "%s╠%s╣%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  Repository     : ${GITHUB_REPO_URL}"
    print_ansi_box_line "  Local Version  : ${local_ver} (${local_sha})"
    print_ansi_box_line "  GitHub Version : ${remote_ver} (${remote_sha})"
    printf "%s╚%s╝%s\n\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"

    if [[ "$local_sha" != "N/A" && "$remote_sha" != "N/A" && "$local_sha" == "$remote_sha" ]]; then
        ok "You are already on the latest commit (${local_sha})."
        if ! confirm_yes_no "Re-sync and verify Node.js, Java, and PM2 anyway?" "n"; then
            return 0
        fi
    else
        if ! confirm_yes_no "Do you want to update now? (.env and DB will be preserved)" "y"; then
            warn "Update cancelled by user."
            return 0
        fi
    fi

    step "[1/5] Backing Up Database & .env Configuration"
    mkdir -p "$BACKUP_ROOT" 2>/dev/null || BACKUP_ROOT="${APP_DIR}/storage/backups"
    mkdir -p "$BACKUP_ROOT"
    local stamp dest tsx_bin
    stamp="$(date +%Y%m%d-%H%M%S)"
    dest="${BACKUP_ROOT}/backup-${stamp}"
    mkdir -p "$dest"
    tsx_bin="$(find_tsx_bin 2>/dev/null || true)"
    if [[ -n "$tsx_bin" ]]; then
        "$tsx_bin" scripts/cli.ts db-backup "$dest" || warn "Database backup skipped."
    fi
    [[ -f "${APP_DIR}/.env" ]] && cp "${APP_DIR}/.env" "${dest}/.env.bak"
    [[ -f "${APP_DIR}/storage/.panel-secrets.json" ]] && cp "${APP_DIR}/storage/.panel-secrets.json" "${dest}/panel-secrets.json.bak"
    ok "Backup saved to ${dest}"

    step "[2/5] Stopping PM2 & Pulling Latest Code from GitHub"
    local pm2_bin=""
    pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
    [[ -n "$pm2_bin" ]] && "$pm2_bin" stop "$PM2_APP_NAME" >/dev/null 2>&1 || true

    if [[ -d "${APP_DIR}/.git" ]]; then
        git fetch "$GITHUB_GIT_URL" "$branch"
        if ! git pull --ff-only "$GITHUB_GIT_URL" "$branch"; then
            warn "Local tracked modifications detected; resetting tracked files to origin/${branch} (preserving .env, storage, runtime, extensions)..."
            git reset --hard FETCH_HEAD
        fi
    else
        local tmp_tgz="/tmp/ptero-js-update.tar.gz"
        local tmp_dir="/tmp/ptero-js-extract-${stamp}"
        curl -fsSL "${GITHUB_REPO_URL}/archive/refs/heads/${branch}.tar.gz" -o "$tmp_tgz"
        mkdir -p "$tmp_dir"
        tar -xzf "$tmp_tgz" -C "$tmp_dir" --strip-components=1
        tar -cf - --exclude=.env --exclude=storage --exclude=runtime --exclude=node_modules -C "$tmp_dir" . | tar -xf - -C "$APP_DIR"
        rm -rf "$tmp_tgz" "$tmp_dir"
    fi
    ok "Latest code pulled from GitHub."

    step "[3/5] Auto-Checking VPS Requirements (Node.js, Java, PM2)"
    ensure_node_runtime
    ensure_java_runtime
    ensure_pm2

    step "[4/5] Updating Dependencies, Rebuilding & Running Pending Migrations"
    install_npm_deps
    build_frontend_if_needed "false"
    tsx_bin="$(find_tsx_bin)"
    "$tsx_bin" scripts/cli.ts migrate

    step "[5/5] Restarting PM2 & Verifying Health"
    local port
    port="$(get_env_port)"
    start_panel_pm2 "$port"
    verify_panel "$port" || true
    ok "Panel updated successfully to $(get_local_version)!"
}

# ------------------------------------------------------------------------------
# Menu Option 3: Create / Reset Admin User
# ------------------------------------------------------------------------------
action_create_admin() {
    clear_screen_safe
    print_section_header "3) CREATE / RESET ADMIN USER — ptero-js"

    if [[ ! -d "$APP_DIR" || ! -f "${APP_DIR}/scripts/cli.ts" ]]; then
        err "Panel installation not found at ${APP_DIR}. Run Option 1 (Panel Install) first."
        return 1
    fi

    ensure_node_runtime
    if ! find_tsx_bin >/dev/null 2>&1; then
        install_npm_deps
    fi

    prompt_admin_credentials

    local tsx_bin
    tsx_bin="$(find_tsx_bin)"
    cd "$APP_DIR"
    "$tsx_bin" scripts/cli.ts create-admin "$INPUT_ADMIN_EMAIL" "$INPUT_ADMIN_USERNAME" "$INPUT_ADMIN_PASSWORD"
    ok "Admin user '${INPUT_ADMIN_USERNAME}' (${INPUT_ADMIN_EMAIL}) created/updated successfully!"
}

# ------------------------------------------------------------------------------
# Menu Option 4: Node & Wings Manager
# ------------------------------------------------------------------------------
install_wings_on_this_machine() {
    detect_os
    step "Installing Official Pterodactyl Wings (${WINGS_ARCH})..."

    local wings_dest="/usr/local/bin/wings"
    local cfg_dir="${WINGS_CONFIG_DIR}"
    if [[ "$(id -u)" -ne 0 ]] && ! command -v sudo >/dev/null 2>&1; then
        wings_dest="${APP_DIR}/runtime/bin/wings"
        cfg_dir="${APP_DIR}/runtime/wings-etc"
        mkdir -p "$(dirname "$wings_dest")" "$cfg_dir"
    else
        run_priv mkdir -p "$cfg_dir" /var/lib/pterodactyl/volumes /var/log/pterodactyl /tmp/pterodactyl
    fi

    local dl_url="https://github.com/pterodactyl/wings/releases/latest/download/wings_linux_${WINGS_ARCH}"
    local tmp_wings="/tmp/wings_linux_${WINGS_ARCH}"
    log "Downloading ${dl_url}..."
    curl -fsSL -L "$dl_url" -o "$tmp_wings"
    chmod u+x "$tmp_wings"

    if [[ "$wings_dest" == "/usr/local/bin/wings" ]]; then
        run_priv mv -f "$tmp_wings" "$wings_dest"
        run_priv chmod u+x "$wings_dest"
    else
        mv -f "$tmp_wings" "$wings_dest"
        chmod u+x "$wings_dest"
    fi
    ok "Installed Wings binary: $("$wings_dest" --version 2>/dev/null || echo "$wings_dest")"

    printf "\n%sConfigure /etc/pterodactyl/config.yml%s\n" "${C_WHITE}" "${C_RESET}"
    printf "%sPaste the config.yml generated by Ptero-JS Admin -> Nodes (or enter a file path).%s\n" "${C_DIM}" "${C_RESET}"
    printf "%sPress Ctrl+D on a new line when finished pasting, or type 'SKIP' to configure later.%s\n\n" "${C_DIM}" "${C_RESET}"

    local first_line=""
    read -r -p "Paste YAML or type SKIP > " first_line || true
    if [[ "${first_line^^}" != "SKIP" && -n "$first_line" ]]; then
        local tmp_cfg="/tmp/wings-config-$$.yml"
        if [[ -f "$first_line" ]]; then
            cp "$first_line" "$tmp_cfg"
        else
            {
                printf '%s\n' "$first_line"
                cat
            } > "$tmp_cfg"
        fi
        if [[ "$cfg_dir" == "/etc/pterodactyl" ]]; then
            run_priv mv -f "$tmp_cfg" "${cfg_dir}/config.yml"
            run_priv chmod 600 "${cfg_dir}/config.yml"
        else
            mv -f "$tmp_cfg" "${cfg_dir}/config.yml"
            chmod 600 "${cfg_dir}/config.yml"
        fi
        ok "Saved Wings configuration to ${cfg_dir}/config.yml"
    else
        warn "Skipped config.yml paste. Place your config at ${cfg_dir}/config.yml before starting Wings."
    fi

    if is_systemd_active && [[ "$cfg_dir" == "/etc/pterodactyl" ]]; then
        step "Creating systemd service for Wings..."
        local svc_tmp="/tmp/wings.service"
        cat > "$svc_tmp" <<'EOF'
[Unit]
Description=Pterodactyl Wings Daemon
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
User=root
WorkingDirectory=/etc/pterodactyl
LimitNOFILE=4096
PIDFile=/var/run/wings/daemon.pid
ExecStart=/usr/local/bin/wings
Restart=on-failure
StartLimitInterval=180
StartLimitBurst=30
RestartSec=5s

[Install]
WantedBy=multi-user.target
EOF
        run_priv mv -f "$svc_tmp" /etc/systemd/system/wings.service
        run_priv systemctl daemon-reload
        run_priv systemctl enable --now wings || warn "Wings service created; verify Docker & config.yml then run: systemctl restart wings"
        ok "Wings systemd service configured."
    else
        step "Non-systemd environment detected — registering Wings under PM2 (${WINGS_PM2_APP_NAME})..."
        ensure_node_runtime
        ensure_pm2
        local pm2_bin
        pm2_bin="$(find_pm2_bin)"
        "$pm2_bin" delete "$WINGS_PM2_APP_NAME" >/dev/null 2>&1 || true
        "$pm2_bin" start "$wings_dest" \
            --interpreter none \
            --name "$WINGS_PM2_APP_NAME" \
            -- --config "${cfg_dir}/config.yml"
        "$pm2_bin" save >/dev/null 2>&1 || true
        ok "Started Wings under PM2 (${WINGS_PM2_APP_NAME}). Check logs with: pm2 logs ${WINGS_PM2_APP_NAME}"
    fi
}

action_nodes_manager() {
    clear_screen_safe
    print_section_header "4) NODE & WINGS MANAGER — Hybrid Multi-Node"

    local wings_state
    wings_state="$(get_wings_status_label)"
    printf "  %sLocal Wings Status :%s %s\n" "${C_BOLD}" "${C_RESET}" "$wings_state"
    printf "  %sMode               :%s Local Single-Node (#1) + External Wings Nodes (#2+)\n\n" "${C_BOLD}" "${C_RESET}"

    printf "   %s[1]%s Install & Configure Official Wings on This VPS (Systemd / PM2 Fallback)\n" "${C_GREEN}" "${C_RESET}"
    printf "   %s[2]%s Register External Wings Node in Panel DB & Generate config.yml\n" "${C_CYAN}" "${C_RESET}"
    printf "   %s[3]%s List All Panel Nodes & Live Health Status\n" "${C_BLUE}" "${C_RESET}"
    printf "   %s[4]%s Print config.yml for an Existing Node ID\n" "${C_YELLOW}" "${C_RESET}"
    printf "   %s[0]%s Back to Main Menu\n\n" "${C_DIM}" "${C_RESET}"

    local choice=""
    read -r -p "${C_BOLD}${C_YELLOW}Choose Node action [0-4]: ${C_RESET}" choice
    case "$choice" in
        1)
            install_wings_on_this_machine
            ;;
        2)
            if [[ ! -f "${APP_DIR}/scripts/cli.ts" ]]; then
                err "Panel not installed at ${APP_DIR}."
                return 1
            fi
            export_runtime_path
            local tsx_bin
            tsx_bin="$(find_tsx_bin)"
            local n_name n_fqdn n_scheme n_listen n_sftp n_mem n_disk n_panel
            read -r -p "${C_WHITE}Node Name${C_RESET} (e.g. EU-Wings-01): " n_name
            read -r -p "${C_WHITE}Node FQDN / IP${C_RESET} (e.g. node1.example.com): " n_fqdn
            read -r -p "${C_WHITE}Scheme${C_RESET} [https/http, default: https]: " n_scheme
            n_scheme="${n_scheme:-https}"
            read -r -p "${C_WHITE}Daemon API Port${C_RESET} [default: 8080]: " n_listen
            n_listen="${n_listen:-8080}"
            read -r -p "${C_WHITE}SFTP Port${C_RESET} [default: 2022]: " n_sftp
            n_sftp="${n_sftp:-2022}"
            read -r -p "${C_WHITE}Total RAM (MB)${C_RESET} [default: 8192]: " n_mem
            n_mem="${n_mem:-8192}"
            read -r -p "${C_WHITE}Total Disk (MB)${C_RESET} [default: 51200]: " n_disk
            n_disk="${n_disk:-51200}"
            read -r -p "${C_WHITE}Panel Public URL${C_RESET} (e.g. https://panel.example.com): " n_panel
            cd "$APP_DIR"
            "$tsx_bin" scripts/cli.ts node-add "$n_name" "$n_fqdn" "$n_scheme" "$n_listen" "$n_sftp" "$n_mem" "$n_disk" "$n_panel"
            ;;
        3)
            if [[ ! -f "${APP_DIR}/scripts/cli.ts" ]]; then
                err "Panel not installed at ${APP_DIR}."
                return 1
            fi
            export_runtime_path
            cd "$APP_DIR"
            "$(find_tsx_bin)" scripts/cli.ts nodes-list
            ;;
        4)
            if [[ ! -f "${APP_DIR}/scripts/cli.ts" ]]; then
                err "Panel not installed at ${APP_DIR}."
                return 1
            fi
            local nid nurl
            read -r -p "${C_WHITE}Node ID${C_RESET}: " nid
            read -r -p "${C_WHITE}Panel Public URL${C_RESET} [optional]: " nurl
            export_runtime_path
            cd "$APP_DIR"
            "$(find_tsx_bin)" scripts/cli.ts node-config "$nid" "$nurl"
            ;;
        0|q|Q|"") return 0 ;;
        *) err "Invalid choice '${choice}'." ;;
    esac
}

# ------------------------------------------------------------------------------
# Menu Option 5: Extensions & Blueprints Manager
# ------------------------------------------------------------------------------
action_extensions_manager() {
    clear_screen_safe
    print_section_header "5) EXTENSIONS & BLUEPRINTS MANAGER"

    if [[ ! -f "${APP_DIR}/scripts/cli.ts" ]]; then
        err "Panel not installed at ${APP_DIR}. Run Option 1 (Panel Install) first."
        return 1
    fi

    export_runtime_path
    local tsx_bin
    tsx_bin="$(find_tsx_bin)"
    cd "$APP_DIR"

    printf "  %sInstalled Extensions (/extensions):%s\n" "${C_BOLD}" "${C_RESET}"
    "$tsx_bin" scripts/cli.ts ext-list || true
    printf "\n"

    printf "   %s[1]%s Enable an Extension / Theme\n" "${C_GREEN}" "${C_RESET}"
    printf "   %s[2]%s Disable an Extension / Theme\n" "${C_YELLOW}" "${C_RESET}"
    printf "   %s[3]%s Install Extension from GitHub Repo or Direct .zip URL\n" "${C_CYAN}" "${C_RESET}"
    printf "   %s[4]%s Install Extension from Local .zip File\n" "${C_BLUE}" "${C_RESET}"
    printf "   %s[5]%s Remove a Custom Extension\n" "${C_RED}" "${C_RESET}"
    printf "   %s[0]%s Back to Main Menu\n\n" "${C_DIM}" "${C_RESET}"

    local choice=""
    read -r -p "${C_BOLD}${C_YELLOW}Choose Extension action [0-5]: ${C_RESET}" choice
    case "$choice" in
        1)
            local ext_id=""
            read -r -p "${C_WHITE}Extension ID to enable${C_RESET} (e.g. nooktheme-dark-ui): " ext_id
            [[ -n "$ext_id" ]] && "$tsx_bin" scripts/cli.ts ext-enable "$ext_id"
            ;;
        2)
            local ext_id=""
            read -r -p "${C_WHITE}Extension ID to disable${C_RESET}: " ext_id
            [[ -n "$ext_id" ]] && "$tsx_bin" scripts/cli.ts ext-disable "$ext_id"
            ;;
        3)
            local ext_url=""
            read -r -p "${C_WHITE}GitHub Repo or .zip URL${C_RESET}: " ext_url
            [[ -n "$ext_url" ]] && "$tsx_bin" scripts/cli.ts ext-install-url "$ext_url"
            ;;
        4)
            local zip_path=""
            read -r -p "${C_WHITE}Local .zip Path${C_RESET}: " zip_path
            [[ -n "$zip_path" ]] && "$tsx_bin" scripts/cli.ts ext-install-zip "$zip_path"
            ;;
        5)
            local ext_id=""
            read -r -p "${C_WHITE}Custom Extension ID to remove${C_RESET}: " ext_id
            [[ -n "$ext_id" ]] && "$tsx_bin" scripts/cli.ts ext-remove "$ext_id"
            ;;
        0|q|Q|"") return 0 ;;
        *) err "Invalid choice '${choice}'." ;;
    esac

    local pm2_bin
    pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
    if [[ -n "$pm2_bin" && "$(get_pm2_status_label "$PM2_APP_NAME")" == "online" ]]; then
        if confirm_yes_no "Restart Panel PM2 process to apply backend router changes?" "y"; then
            "$pm2_bin" restart "$PM2_APP_NAME" >/dev/null 2>&1 || true
            ok "Panel restarted."
        fi
    fi
}

# ------------------------------------------------------------------------------
# Menu Option 6: Cloudflare Tunnel via PM2
# ------------------------------------------------------------------------------
extract_trycloudflare_url() {
    local pm2_home="${PM2_HOME:-${HOME}/.pm2}"
    local log_files=("${pm2_home}/logs/${CF_PM2_APP_NAME}-out.log" "${pm2_home}/logs/${CF_PM2_APP_NAME}-error.log")
    local url=""
    for lf in "${log_files[@]}"; do
        if [[ -f "$lf" ]]; then
            local found
            found="$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "$lf" 2>/dev/null | tail -n1 || true)"
            [[ -n "$found" ]] && url="$found"
        fi
    done
    echo "$url"
}

start_cloudflare_pm2_quick() {
    local panel_port="$1"
    local target_url=""
    read -r -p "${C_WHITE}Local Panel URL${C_RESET} ${C_DIM}[default: http://127.0.0.1:${panel_port}]${C_RESET}: " target_url
    target_url="${target_url:-http://127.0.0.1:${panel_port}}"

    local pm2_bin cf_bin
    pm2_bin="$(find_pm2_bin)"
    cf_bin="$(find_cloudflared_bin)"

    step "Starting Cloudflare Quick Tunnel under PM2 (${CF_PM2_APP_NAME})..."
    "$pm2_bin" delete "$CF_PM2_APP_NAME" >/dev/null 2>&1 || true
    rm -f "${PM2_HOME:-${HOME}/.pm2}/logs/${CF_PM2_APP_NAME}-"*.log 2>/dev/null || true

    "$pm2_bin" start "$cf_bin" \
        --interpreter none \
        --name "$CF_PM2_APP_NAME" \
        -- tunnel --no-autoupdate --url "$target_url"
    "$pm2_bin" save >/dev/null 2>&1 || true

    if is_systemd_active; then
        "$pm2_bin" startup systemd -u "$(whoami)" --hp "$HOME" >/dev/null 2>&1 || true
        "$pm2_bin" save >/dev/null 2>&1 || true
    fi

    log "Waiting for TryCloudflare public HTTPS URL..."
    local cf_url=""
    for _ in $(seq 1 15); do
        cf_url="$(extract_trycloudflare_url)"
        [[ -n "$cf_url" ]] && break
        sleep 1
    done

    printf "\n%s╔%s╗%s\n" "${C_GREEN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  ${C_WHITE}Cloudflare Quick Tunnel Running via PM2${C_RESET}"
    printf "%s╠%s╣%s\n" "${C_GREEN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  PM2 App      : ${CF_PM2_APP_NAME}"
    print_ansi_box_line "  Target       : ${target_url}"
    if [[ -n "$cf_url" ]]; then
        print_ansi_box_line "  Public URL   : ${cf_url}"
    else
        print_ansi_box_line "  Public URL   : Check -> pm2 logs ${CF_PM2_APP_NAME}"
    fi
    printf "%s╚%s╝%s\n" "${C_GREEN}" "${BOX_BAR}" "${C_RESET}"
}

parse_cloudflare_token() {
    local input="$1"
    local cleaned
    cleaned="$(printf '%s' "$input" \
        | tr -d '\r' \
        | sed -E $'s/\x1b\\[[0-9;?]*[ -/]*[@-~]//g' \
        | tr -d "\"'\`" \
        | tr '\n\t' '  ')"

    local tok=""
    tok="$(printf '%s\n' "$cleaned" | sed -nE 's/.*--token[[:space:]=]+([A-Za-z0-9_+\/=-]{20,}).*/\1/p' | tail -n1 || true)"
    if [[ -n "$tok" ]]; then printf '%s' "$tok"; return 0; fi

    tok="$(printf '%s\n' "$cleaned" | sed -nE 's/.*service[[:space:]]+install[[:space:]]+([A-Za-z0-9_+\/=-]{20,}).*/\1/p' | tail -n1 || true)"
    if [[ -n "$tok" ]]; then printf '%s' "$tok"; return 0; fi

    tok="$(printf '%s\n' "$cleaned" | grep -Eo 'eyJ[A-Za-z0-9_+/=-]{20,}' | tail -n1 || true)"
    if [[ -n "$tok" ]]; then printf '%s' "$tok"; return 0; fi

    local trimmed
    trimmed="$(printf '%s' "$cleaned" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
    if [[ "$trimmed" =~ ^[A-Za-z0-9_+/=-]{20,}$ ]]; then
        printf '%s' "$trimmed"
        return 0
    fi
    return 1
}

start_cloudflare_pm2_token() {
    local panel_port="$1"
    local prefilled="${2:-${CLOUDFLARE_TOKEN:-}}"
    local parsed_token=""

    if [[ -n "$prefilled" ]]; then
        parsed_token="$(parse_cloudflare_token "$prefilled" || true)"
        if [[ -z "$parsed_token" ]]; then
            err "Provided Cloudflare Tunnel token is invalid."
            return 1
        fi
    else
        [[ -t 0 ]] && stty echo 2>/dev/null || true
        printf "\n%sPaste your Cloudflare Tunnel Token below and press Enter.%s\n" "${C_WHITE}" "${C_RESET}"
        printf "%sSupports: raw token, 'cloudflared service install <token>', or full Cloudflare command.%s\n" "${C_DIM}" "${C_RESET}"
        printf "%sType 0 to cancel and go back.%s\n\n" "${C_DIM}" "${C_RESET}"

        local first_line="" combined="" extra_line=""
        while true; do
            printf "Token > "
            if ! IFS= read -r first_line; then
                warn "Cancelled."
                return 0
            fi
            local check_cancel
            check_cancel="$(printf '%s' "$first_line" | tr -d '\r' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
            if [[ "$check_cancel" == "0" || "${check_cancel,,}" == "q" || "${check_cancel,,}" == "cancel" ]]; then
                warn "Cloudflare token setup cancelled."
                return 0
            fi
            [[ -z "$check_cancel" ]] && continue

            combined="$first_line"
            parsed_token="$(parse_cloudflare_token "$combined" || true)"
            if [[ -z "$parsed_token" ]]; then
                for _ in $(seq 1 12); do
                    if IFS= read -r -t 0.25 extra_line; then
                        combined="${combined} ${extra_line}"
                        parsed_token="$(parse_cloudflare_token "$combined" || true)"
                        [[ -n "$parsed_token" ]] && break
                    else
                        break
                    fi
                done
            fi
            if [[ -n "$parsed_token" ]]; then
                if [[ -t 0 ]]; then
                    while IFS= read -r -t 0.05 _; do :; done
                fi
                break
            fi
            err "Could not detect a valid Cloudflare Tunnel token. Try again or type 0 to cancel."
        done
    fi

    local pm2_bin cf_bin
    pm2_bin="$(find_pm2_bin)"
    cf_bin="$(find_cloudflared_bin)"

    step "Starting Named Cloudflare Tunnel under PM2 (${CF_PM2_APP_NAME})..."
    "$pm2_bin" delete "$CF_PM2_APP_NAME" >/dev/null 2>&1 || true
    rm -f "${PM2_HOME:-${HOME}/.pm2}/logs/${CF_PM2_APP_NAME}-"*.log 2>/dev/null || true

    "$pm2_bin" start "$cf_bin" \
        --interpreter none \
        --name "$CF_PM2_APP_NAME" \
        -- tunnel --no-autoupdate run --token "$parsed_token"
    "$pm2_bin" save >/dev/null 2>&1 || true

    if is_systemd_active; then
        "$pm2_bin" startup systemd -u "$(whoami)" --hp "$HOME" >/dev/null 2>&1 || true
        "$pm2_bin" save >/dev/null 2>&1 || true
    fi

    sleep 2
    local live_state
    live_state="$(get_pm2_status_label "$CF_PM2_APP_NAME")"
    if [[ "$live_state" == "online" ]]; then
        ok "Cloudflare Token Tunnel '${CF_PM2_APP_NAME}' is online under PM2!"
        log "In Cloudflare Zero Trust -> Public Hostname, point service URL to: http://127.0.0.1:${panel_port}"
    else
        warn "Cloudflare tunnel status is '${live_state}'. Recent logs:"
        "$pm2_bin" logs "$CF_PM2_APP_NAME" --lines 15 --nostream || true
    fi
}

action_cloudflare_pm2() {
    local sub_action="${1:-}"
    local sub_arg="${2:-}"

    clear_screen_safe
    print_section_header "6) CLOUDFLARE PM2 — Tunnel Manager"

    install_system_packages
    ensure_node_runtime
    ensure_pm2
    ensure_cloudflared_bin

    local panel_port pm2_bin cf_state cf_url
    panel_port="$(get_env_port)"
    pm2_bin="$(find_pm2_bin)"
    cf_state="$(get_pm2_status_label "$CF_PM2_APP_NAME")"
    cf_url="$(extract_trycloudflare_url)"

    if [[ -n "$sub_action" ]]; then
        case "$sub_action" in
            quick) start_cloudflare_pm2_quick "$panel_port"; return $? ;;
            token) start_cloudflare_pm2_token "$panel_port" "$sub_arg"; return $? ;;
            stop)
                "$pm2_bin" stop "$CF_PM2_APP_NAME" >/dev/null 2>&1 || true
                "$pm2_bin" delete "$CF_PM2_APP_NAME" >/dev/null 2>&1 || true
                "$pm2_bin" save >/dev/null 2>&1 || true
                ok "Stopped and removed Cloudflare PM2 tunnel '${CF_PM2_APP_NAME}'."
                return 0
                ;;
            status)
                "$pm2_bin" status "$CF_PM2_APP_NAME" || true
                "$pm2_bin" logs "$CF_PM2_APP_NAME" --lines 20 --nostream || true
                return 0
                ;;
        esac
    fi

    printf "  %sTunnel Status :%s %s\n" "${C_BOLD}" "${C_RESET}" "$cf_state"
    [[ -n "$cf_url" ]] && printf "  %sLast URL      :%s %s\n" "${C_BOLD}" "${C_RESET}" "$cf_url"
    printf "  %sPanel Target  :%s http://127.0.0.1:%s\n\n" "${C_BOLD}" "${C_RESET}" "$panel_port"

    printf "   %s[1]%s Start Quick Tunnel (Free *.trycloudflare.com HTTPS URL)\n" "${C_GREEN}" "${C_RESET}"
    printf "   %s[2]%s Start Named Tunnel (Cloudflare Zero Trust Token)\n" "${C_CYAN}" "${C_RESET}"
    printf "   %s[3]%s Tunnel Status & Recent Logs\n" "${C_BLUE}" "${C_RESET}"
    printf "   %s[4]%s Stop & Remove Cloudflare PM2 Process\n" "${C_RED}" "${C_RESET}"
    printf "   %s[0]%s Back to Main Menu\n\n" "${C_DIM}" "${C_RESET}"

    local cf_choice=""
    read -r -p "${C_BOLD}${C_YELLOW}Choose Cloudflare action [0-4]: ${C_RESET}" cf_choice
    case "$cf_choice" in
        1) start_cloudflare_pm2_quick "$panel_port" ;;
        2) start_cloudflare_pm2_token "$panel_port" ;;
        3)
            "$pm2_bin" status "$CF_PM2_APP_NAME" || true
            local live_url
            live_url="$(extract_trycloudflare_url)"
            [[ -n "$live_url" ]] && ok "Active TryCloudflare URL: ${live_url}"
            "$pm2_bin" logs "$CF_PM2_APP_NAME" --lines 20 --nostream || true
            ;;
        4)
            "$pm2_bin" stop "$CF_PM2_APP_NAME" >/dev/null 2>&1 || true
            "$pm2_bin" delete "$CF_PM2_APP_NAME" >/dev/null 2>&1 || true
            "$pm2_bin" save >/dev/null 2>&1 || true
            ok "Stopped and removed Cloudflare PM2 tunnel '${CF_PM2_APP_NAME}'."
            ;;
        0|q|Q|"") return 0 ;;
        *) err "Invalid choice '${cf_choice}'." ;;
    esac
}

# ------------------------------------------------------------------------------
# Menu Option 7: Full Uninstall
# ------------------------------------------------------------------------------
action_uninstall() {
    local force_purge="${1:-false}"
    if [[ "$force_purge" != "true" ]]; then
        clear_screen_safe
        print_section_header "7) UNINSTALL — Full VPS Removal"
        printf "%sThis will permanently remove:%s\n" "${C_RED}" "${C_RESET}"
        printf "  • PM2 processes ('%s', '%s', '%s', Playit tunnels)\n" "${PM2_APP_NAME}" "${CF_PM2_APP_NAME}" "${WINGS_PM2_APP_NAME}"
        printf "  • Entire project directory: %s\n" "${APP_DIR}"
        printf "  • All local databases, backups, runtimes, extensions, and server files inside it\n\n"

        local confirm_word=""
        read -r -p "${C_RED}Type YES to permanently remove ptero-js from this VPS: ${C_RESET}" confirm_word
        if [[ "$confirm_word" != "YES" ]]; then
            warn "Uninstall cancelled."
            return 0
        fi
    fi

    step "Stopping and Removing PM2 Processes..."
    local pm2_bin=""
    pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
    if [[ -n "$pm2_bin" ]]; then
        for app in "$PM2_APP_NAME" "$CF_PM2_APP_NAME" "$WINGS_PM2_APP_NAME"; do
            "$pm2_bin" stop "$app" >/dev/null 2>&1 || true
            "$pm2_bin" delete "$app" >/dev/null 2>&1 || true
        done
        for papp in $("$pm2_bin" jlist 2>/dev/null | grep -Eo '"name":"ptero-playit-[a-zA-Z0-9_-]+"' | cut -d'"' -f4 | sort -u || true); do
            "$pm2_bin" stop "$papp" >/dev/null 2>&1 || true
            "$pm2_bin" delete "$papp" >/dev/null 2>&1 || true
        done
        "$pm2_bin" save --force >/dev/null 2>&1 || "$pm2_bin" save >/dev/null 2>&1 || true
        ok "Removed PM2 processes."
    fi

    if [[ -f "${APP_DIR}/storage/panel.pid" ]]; then
        kill "$(cat "${APP_DIR}/storage/panel.pid")" >/dev/null 2>&1 || true
    fi

    if is_systemd_active && [[ -f "/etc/systemd/system/${LEGACY_SERVICE_NAME}.service" ]]; then
        run_priv systemctl stop "$LEGACY_SERVICE_NAME" >/dev/null 2>&1 || true
        run_priv systemctl disable "$LEGACY_SERVICE_NAME" >/dev/null 2>&1 || true
        run_priv rm -f "/etc/systemd/system/${LEGACY_SERVICE_NAME}.service"
        run_priv systemctl daemon-reload >/dev/null 2>&1 || true
    fi

    step "Removing Project Directory (${APP_DIR})..."
    cd /tmp
    if [[ -n "$APP_DIR" && "$APP_DIR" != "/" && "$APP_DIR" != "/root" && "$APP_DIR" != "/home" ]]; then
        rm -rf "$APP_DIR"
        ok "Fully removed ${APP_DIR} from this VPS."
    else
        err "Refusing unsafe directory deletion path: '${APP_DIR}'"
        return 1
    fi

    ok "ptero-js has been completely uninstalled."
    exit 0
}

# ------------------------------------------------------------------------------
# Bold ptero-js Main Menu UI (Matching Jishnu's Exact Box Layout)
# ------------------------------------------------------------------------------
clear_screen_safe() {
    if [[ -t 1 ]]; then
        clear 2>/dev/null || printf "\033[2J\033[H"
    fi
}

print_ansi_box_line() {
    local content="$1"
    local plain
    plain="$(printf '%b' "$content" | sed -r 's/\x1B\[[0-9;]*[mK]//g')"
    local width="$BOX_WIDTH"
    local len=${#plain}
    local pad=$(( width - len ))
    (( pad < 0 )) && pad=0
    printf "%s║%s%b%*s%s║%s\n" "${C_CYAN}" "${C_RESET}" "$content" "$pad" "" "${C_CYAN}" "${C_RESET}"
}

print_section_header() {
    local title="$1"
    printf "%s╔%s╗%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  ${C_BOLD}${C_WHITE}${title}${C_RESET}"
    printf "%s╚%s╝%s\n\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
}

render_main_menu() {
    clear_screen_safe
    export_runtime_path

    local node_badge java_badge pm2_badge wings_badge panel_badge
    local nbin jbin pbin pm2_state wings_state port_num

    nbin="$(find_node_bin 2>/dev/null || true)"
    if [[ -n "$nbin" ]]; then
        node_badge="${C_GREEN}[OK] $("$nbin" -v 2>/dev/null)${C_RESET}"
    else
        node_badge="${C_RED}[MISSING]${C_RESET}"
    fi

    jbin="$(find_java_bin 2>/dev/null || true)"
    if [[ -n "$jbin" ]]; then
        local jshort
        jshort="$("$jbin" -version 2>&1 | head -n1 | sed -E 's/.*"([^"]+)".*/\1/' || echo 'ready')"
        java_badge="${C_GREEN}[OK] ${jshort}${C_RESET}"
    else
        java_badge="${C_RED}[MISSING]${C_RESET}"
    fi

    pbin="$(find_pm2_bin 2>/dev/null || true)"
    pm2_state="$(get_pm2_status_label "$PM2_APP_NAME")"
    if [[ -n "$pbin" ]]; then
        pm2_badge="${C_GREEN}[OK]${C_RESET}"
    else
        pm2_badge="${C_RED}[MISSING]${C_RESET}"
    fi

    wings_state="$(get_wings_status_label)"
    if [[ "$wings_state" == running* ]]; then
        wings_badge="${C_GREEN}[${wings_state}]${C_RESET}"
    elif [[ "$wings_state" == "stopped" ]]; then
        wings_badge="${C_YELLOW}[Stopped]${C_RESET}"
    else
        wings_badge="${C_DIM}[None]${C_RESET}"
    fi

    port_num="$(get_env_port)"
    if [[ ! -f "${APP_DIR}/.env" ]]; then
        panel_badge="${C_YELLOW}Not Installed${C_RESET}"
    elif [[ "$pm2_state" == "online" ]] || curl -fsS --max-time 1 "http://127.0.0.1:${port_num}/healthz" >/dev/null 2>&1; then
        panel_badge="${C_GREEN}Running${C_RESET} ${C_DIM}(Port ${port_num}, $(get_env_db_type))${C_RESET}"
    else
        panel_badge="${C_RED}Stopped${C_RESET} ${C_DIM}(Port ${port_num})${C_RESET}"
    fi

    printf "%s╔%s╗%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "   ${C_WHITE}PTERO-JS${C_RESET} ${C_DIM}• Pterodactyl v${PANEL_VERSION} (Node.js + Java)${C_RESET}"
    print_ansi_box_line "   ${C_DIM}Made by Jishnu & VoidStarkXD (JTG STUDIO 2026) • Docker/Lightweight VPS${C_RESET}"
    printf "%s╠%s╣%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line "  ${C_BOLD}Panel :${C_RESET} ${panel_badge}"
    print_ansi_box_line "  ${C_BOLD}Node  :${C_RESET} ${node_badge}  ${C_BOLD}Java:${C_RESET} ${java_badge}"
    print_ansi_box_line "  ${C_BOLD}PM2   :${C_RESET} ${pm2_badge}  ${C_BOLD}Wings:${C_RESET} ${wings_badge}"
    print_ansi_box_line "  ${C_BOLD}Path  :${C_RESET} ${APP_DIR}"
    printf "%s╠%s╣%s\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_GREEN}[1]${C_RESET}  ${C_WHITE}Panel Install${C_RESET}"
    print_ansi_box_line "        ${C_DIM}Auto-install Node 22+, Java 21, PM2, Build & Admin • Port 80${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_BLUE}[2]${C_RESET}  ${C_WHITE}Update Panel${C_RESET}"
    print_ansi_box_line "        ${C_DIM}Pull latest GitHub commits, migrate & restart (keeps .env/DB)${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_YELLOW}[3]${C_RESET}  ${C_WHITE}Create / Reset Admin User${C_RESET}"
    print_ansi_box_line "        ${C_DIM}Create or update an Administrator login account${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_MAGENTA}[4]${C_RESET}  ${C_WHITE}Node & Wings Manager${C_RESET}"
    print_ansi_box_line "        ${C_DIM}Install/link official Wings VPS nodes & generate config.yml${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_CYAN}[5]${C_RESET}  ${C_WHITE}Extensions & Blueprints Manager${C_RESET}"
    print_ansi_box_line "        ${C_DIM}Install, toggle, or remove modular extensions & themes${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_CYAN}[6]${C_RESET}  ${C_WHITE}Cloudflare PM2${C_RESET}"
    print_ansi_box_line "        ${C_DIM}Setup cloudflared tunnel under PM2 (Quick or Token HTTPS URL)${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_RED}[7]${C_RESET}  ${C_WHITE}Uninstall${C_RESET}"
    print_ansi_box_line "        ${C_DIM}Stop PM2 services and cleanly remove ${APP_DIR}${C_RESET}"
    print_ansi_box_line ""
    print_ansi_box_line "   ${C_DIM}[0]${C_RESET}  Exit"
    printf "%s╚%s╝%s\n\n" "${C_CYAN}" "${BOX_BAR}" "${C_RESET}"
}

main_menu_loop() {
    local choice=""
    while true; do
        render_main_menu
        read -r -p "${C_BOLD}${C_YELLOW}Select an option [0-7]: ${C_RESET}" choice
        case "$choice" in
            1) action_install || true; pause_prompt ;;
            2) action_update || true; pause_prompt ;;
            3) action_create_admin || true; pause_prompt ;;
            4) action_nodes_manager || true; pause_prompt ;;
            5) action_extensions_manager || true; pause_prompt ;;
            6) action_cloudflare_pm2 || true; pause_prompt ;;
            7) action_uninstall "false" || true; pause_prompt ;;
            0|q|Q|exit)
                printf "%sGoodbye!%s\n" "${C_CYAN}" "${C_RESET}"
                exit 0
                ;;
            *)
                err "Invalid choice '${choice}'. Enter 0 through 7."
                sleep 1
                ;;
        esac
    done
}

# ------------------------------------------------------------------------------
# Entry Point (Interactive Main Menu OR Subcommand Automation)
# ------------------------------------------------------------------------------
if [[ $# -eq 0 ]]; then
    main_menu_loop
fi

case "${1:-}" in
    menu)       main_menu_loop ;;
    install)    action_install ;;
    update)     action_update ;;
    admin)      action_create_admin ;;
    nodes)      action_nodes_manager ;;
    extensions) action_extensions_manager ;;
    cloudflare) action_cloudflare_pm2 "${2:-}" "${3:-}" ;;
    uninstall)
        if [[ "${2:-}" == "--purge" ]]; then
            action_uninstall "true"
        else
            action_uninstall "false"
        fi
        ;;
    status)
        export_runtime_path
        echo "=== ptero-js Panel Status ==="
        echo "Version : $(get_local_version)"
        echo "Credits : Pterodactyl® v1.15.2 (MIT) • Jishnu & VoidStarkXD (JTG STUDIO 2026)"
        echo "App Dir : ${APP_DIR}"
        echo "Port    : $(get_env_port)"
        echo "DB      : $(get_env_db_type)"
        echo "Node.js : $(find_node_bin >/dev/null 2>&1 && "$(find_node_bin)" -v || echo 'missing')"
        echo "Java    : $(find_java_bin >/dev/null 2>&1 && "$(find_java_bin)" -version 2>&1 | head -n1 || echo 'missing')"
        echo "Wings   : $(get_wings_status_label)"
        pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
        if [[ -n "$pm2_bin" ]]; then
            "$pm2_bin" status "$PM2_APP_NAME" || true
            "$pm2_bin" status "$CF_PM2_APP_NAME" 2>/dev/null || true
            "$pm2_bin" status "$WINGS_PM2_APP_NAME" 2>/dev/null || true
        else
            echo "PM2     : missing"
        fi
        ;;
    start)
        export_runtime_path
        start_panel_pm2 "$(get_env_port)"
        ;;
    stop)
        export_runtime_path
        pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
        if [[ -n "$pm2_bin" ]]; then
            "$pm2_bin" stop "$PM2_APP_NAME" && ok "Stopped."
        elif [[ -f "${APP_DIR}/storage/panel.pid" ]]; then
            kill "$(cat "${APP_DIR}/storage/panel.pid")" 2>/dev/null && rm -f "${APP_DIR}/storage/panel.pid" && ok "Stopped."
        else
            warn "No running PM2 or PID process found."
        fi
        ;;
    restart)
        export_runtime_path
        pm2_bin="$(find_pm2_bin 2>/dev/null || true)"
        if [[ -n "$pm2_bin" ]]; then
            "$pm2_bin" restart "$PM2_APP_NAME" && ok "Restarted."
        else
            start_panel_pm2 "$(get_env_port)"
        fi
        ;;
    version)
        echo "ptero-js v$(get_local_version) (Pterodactyl® v1.15.2 • Jishnu & VoidStarkXD / JTG STUDIO 2026)"
        ;;
    *)
        echo "Usage: bash install.sh [menu|install|update|admin|nodes|extensions|cloudflare|uninstall [--purge]|status|start|stop|restart|version]"
        exit 1
        ;;
esac

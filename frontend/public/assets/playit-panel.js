(function () {
    'use strict';

    var POLL_INTERVAL_MS = 3000;
    var STYLE_ID = 'ptero-playit-styles';
    var ROOT_ID = 'ptero-playit-root';
    var TAB_ATTR = 'data-ptero-playit-tab';
    var HIDDEN_ATTR = 'data-ptero-playit-hidden';

    var activeServerId = null;
    var pollTimer = null;
    var currentState = null;
    var lastStateKey = null;
    var busyAction = null;
    var bannerMessage = null; // { type: 'success' | 'error' | 'info', text: string }
    var secretInputValue = '';
    var copyFeedbackKey = null;
    var copyFeedbackTimer = null;
    var observerTimer = null;

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = [
            '.ptero-playit-wrap{max-width:1200px;margin:2rem auto;padding:0 1rem 3rem;color:#e2e8f0;font-family:inherit;}',
            '.ptero-playit-hero{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:1rem;background:#28333e;border:1px solid #3c4b5c;border-radius:.5rem;padding:1.25rem 1.5rem;margin-bottom:1.25rem;box-shadow:0 4px 14px rgba(0,0,0,.22);}',
            '.ptero-playit-hero-info{flex:1 1 360px;min-width:0;}',
            '.ptero-playit-title-row{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap;}',
            '.ptero-playit-title{margin:0;font-size:1.35rem;font-weight:700;color:#f8fafc;letter-spacing:-.01em;}',
            '.ptero-playit-sub{margin:.35rem 0 0;font-size:.875rem;color:#94a3b8;}',
            '.ptero-playit-badge{display:inline-flex;align-items:center;gap:.4rem;font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em;padding:.25rem .65rem;border-radius:9999px;border:1px solid transparent;}',
            '.ptero-playit-badge.online{background:rgba(16,185,129,.16);color:#34d399;border-color:rgba(16,185,129,.4);}',
            '.ptero-playit-badge.waiting_claim{background:rgba(245,158,11,.16);color:#fbbf24;border-color:rgba(245,158,11,.4);}',
            '.ptero-playit-badge.starting{background:rgba(59,130,246,.18);color:#60a5fa;border-color:rgba(59,130,246,.4);}',
            '.ptero-playit-badge.error{background:rgba(239,68,68,.16);color:#f87171;border-color:rgba(239,68,68,.4);}',
            '.ptero-playit-badge.offline{background:rgba(148,163,184,.14);color:#cbd5e1;border-color:rgba(148,163,184,.3);}',
            '.ptero-playit-runner-chip{display:inline-flex;align-items:center;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.75rem;color:#93c5fd;background:rgba(30,58,138,.35);border:1px solid rgba(59,130,246,.35);padding:.2rem .55rem;border-radius:.35rem;}',
            '.ptero-playit-actions{display:flex;flex-wrap:wrap;gap:.5rem;flex-shrink:0;}',
            '.ptero-playit-btn{display:inline-flex;align-items:center;justify-content:center;gap:.4rem;font-size:.82rem;font-weight:600;padding:.52rem .95rem;border-radius:.375rem;border:1px solid transparent;cursor:pointer;transition:background .15s,border-color .15s,opacity .15s;color:#fff;text-decoration:none;}',
            '.ptero-playit-btn:disabled{opacity:.55;cursor:not-allowed;}',
            '.ptero-playit-btn.primary{background:#0069ff;border-color:#005ce6;}',
            '.ptero-playit-btn.primary:hover:not(:disabled){background:#0058d6;}',
            '.ptero-playit-btn.success{background:#059669;border-color:#047857;}',
            '.ptero-playit-btn.success:hover:not(:disabled){background:#047857;}',
            '.ptero-playit-btn.secondary{background:#334155;border-color:#475569;color:#e2e8f0;}',
            '.ptero-playit-btn.secondary:hover:not(:disabled){background:#475569;}',
            '.ptero-playit-btn.danger{background:#dc2626;border-color:#b91c1c;}',
            '.ptero-playit-btn.danger:hover:not(:disabled){background:#b91c1c;}',
            '.ptero-playit-alert{border-radius:.45rem;padding:.85rem 1rem;margin-bottom:1.25rem;font-size:.875rem;border:1px solid;display:flex;align-items:center;justify-content:space-between;gap:1rem;}',
            '.ptero-playit-alert.success{background:rgba(16,185,129,.12);border-color:rgba(16,185,129,.35);color:#a7f3d0;}',
            '.ptero-playit-alert.error{background:rgba(239,68,68,.12);border-color:rgba(239,68,68,.4);color:#fecaca;}',
            '.ptero-playit-alert.info{background:rgba(59,130,246,.12);border-color:rgba(59,130,246,.35);color:#bfdbfe;}',
            '.ptero-playit-alert.warn{background:rgba(245,158,11,.14);border-color:rgba(245,158,11,.45);color:#fde68a;}',
            '.ptero-playit-state-ok{color:#34d399;font-weight:600;}',
            '.ptero-playit-state-warn{color:#fbbf24;font-weight:600;}',
            '.ptero-playit-claim{background:linear-gradient(135deg,rgba(245,158,11,.15),rgba(0,105,255,.12));border:1px solid rgba(245,158,11,.45);border-radius:.5rem;padding:1.15rem 1.25rem;margin-bottom:1.25rem;}',
            '.ptero-playit-claim h2{margin:0 0 .35rem;font-size:1rem;font-weight:700;color:#fcd34d;}',
            '.ptero-playit-claim p{margin:0 0 .75rem;font-size:.85rem;color:#e2e8f0;}',
            '.ptero-playit-claim-row{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem;}',
            '.ptero-playit-code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.85rem;background:#0f172a;color:#38bdf8;border:1px solid #334155;border-radius:.35rem;padding:.45rem .7rem;word-break:break-all;}',
            '.ptero-playit-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1.25rem;margin-bottom:1.25rem;}',
            '@media (max-width:860px){.ptero-playit-grid{grid-template-columns:1fr;}}',
            '.ptero-playit-card{background:#28333e;border:1px solid #3c4b5c;border-radius:.5rem;overflow:hidden;display:flex;flex-direction:column;}',
            '.ptero-playit-card-head{background:#212b35;border-bottom:1px solid #3c4b5c;padding:.8rem 1.15rem;display:flex;align-items:center;justify-content:space-between;gap:.75rem;}',
            '.ptero-playit-card-head h2{margin:0;font-size:.82rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#cbd5e1;}',
            '.ptero-playit-card-body{padding:1.15rem;flex:1;}',
            '.ptero-playit-kv{display:grid;grid-template-columns:130px 1fr;gap:.55rem .75rem;font-size:.84rem;align-items:center;}',
            '.ptero-playit-k{color:#94a3b8;font-weight:500;}',
            '.ptero-playit-v{color:#f1f5f9;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.82rem;word-break:break-all;}',
            '.ptero-playit-target-box{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem;margin-bottom:.85rem;}',
            '.ptero-playit-hint{font-size:.8rem;color:#94a3b8;line-height:1.45;margin:.5rem 0 0;}',
            '.ptero-playit-tunnel-list{display:flex;flex-direction:column;gap:.5rem;margin-top:.85rem;}',
            '.ptero-playit-tunnel-item{display:flex;align-items:center;justify-content:space-between;gap:.6rem;background:#1b242d;border:1px solid #334155;border-radius:.375rem;padding:.55rem .75rem;}',
            '.ptero-playit-input{width:100%;box-sizing:border-box;background:#161e27;border:1px solid #475569;border-radius:.375rem;padding:.58rem .75rem;color:#f8fafc;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.84rem;margin:.4rem 0 .75rem;}',
            '.ptero-playit-input:focus{outline:none;border-color:#0069ff;box-shadow:0 0 0 2px rgba(0,105,255,.25);}',
            '.ptero-playit-label{display:block;font-size:.82rem;font-weight:600;color:#cbd5e1;}',
            '.ptero-playit-logs{background:#0b111a;color:#cbd5e1;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:.78rem;line-height:1.5;padding:1rem;min-height:220px;max-height:360px;overflow-y:auto;white-space:pre-wrap;word-break:break-word;margin:0;}',
            'a[' + TAB_ATTR + '="1"].active{color:#f8fafc !important;box-shadow:inset 0 -2px #38bdf8 !important;}',
        ].join('');
        document.head.appendChild(style);
    }

    function getCookie(name) {
        var prefix = name + '=';
        var parts = document.cookie.split(';');
        for (var i = 0; i < parts.length; i++) {
            var c = parts[i].trim();
            if (c.indexOf(prefix) === 0) {
                try {
                    return decodeURIComponent(c.slice(prefix.length));
                } catch (e) {
                    return c.slice(prefix.length);
                }
            }
        }
        return '';
    }

    function getCsrfToken() {
        var cookieTok = getCookie('XSRF-TOKEN');
        if (cookieTok) return cookieTok;
        var meta = document.querySelector('meta[name="csrf-token"]');
        return meta ? meta.getAttribute('content') || '' : '';
    }

    function parseServerRoute(pathname) {
        var m = pathname.match(/^\/server\/([a-zA-Z0-9_-]+)(?:\/(.*))?$/);
        if (!m) return null;
        var rest = (m[2] || '').replace(/\/+$/, '');
        return {
            serverId: m[1],
            isPlayit: rest === 'playit',
        };
    }

    function formatUptime(ms) {
        if (!ms || ms < 1000) return '—';
        var totalSec = Math.floor(ms / 1000);
        var d = Math.floor(totalSec / 86400);
        var h = Math.floor((totalSec % 86400) / 3600);
        var m = Math.floor((totalSec % 3600) / 60);
        var s = totalSec % 60;
        if (d > 0) return d + 'd ' + h + 'h ' + m + 'm';
        if (h > 0) return h + 'h ' + m + 'm ' + s + 's';
        if (m > 0) return m + 'm ' + s + 's';
        return s + 's';
    }

    function statusLabel(status, runner) {
        var suffix = runner === 'pm2' ? ' (PM2)' : ' (Managed)';
        switch (status) {
            case 'online':
                return 'Online' + suffix;
            case 'waiting_claim':
                return 'Waiting for Claim';
            case 'starting':
                return 'Starting...';
            case 'error':
                return 'Error';
            default:
                return 'Offline';
        }
    }

    function isSafeClaimUrl(url) {
        return typeof url === 'string' && /^https:\/\/playit\.gg\/claim\/[A-Za-z0-9_-]{4,64}$/.test(url);
    }

    async function apiRequest(serverId, method, suffix, body) {
        var headers = { Accept: 'application/json' };
        var csrf = getCsrfToken();
        if (csrf) {
            headers['X-XSRF-TOKEN'] = csrf;
            headers['X-CSRF-TOKEN'] = csrf;
        }
        var opts = {
            method: method,
            credentials: 'same-origin',
            headers: headers,
        };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        var res = await fetch('/api/client/servers/' + encodeURIComponent(serverId) + '/playit' + suffix, opts);
        var json = null;
        try {
            json = await res.json();
        } catch (e) {
            json = null;
        }
        if (!res.ok) {
            var detail =
                (json && json.errors && json.errors[0] && json.errors[0].detail) ||
                'Request failed (' + res.status + ')';
            throw new Error(detail);
        }
        return json && json.attributes ? json.attributes : null;
    }

    function copyText(key, value) {
        var done = function () {
            copyFeedbackKey = key;
            if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
            copyFeedbackTimer = setTimeout(function () {
                copyFeedbackKey = null;
                renderView();
            }, 1800);
            renderView();
        };

        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(value).then(done).catch(function () {
                fallbackCopy(value);
                done();
            });
        } else {
            fallbackCopy(value);
            done();
        }
    }

    function fallbackCopy(value) {
        var ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand('copy');
        } catch (e) {
            // ignore
        }
        document.body.removeChild(ta);
    }

    function el(tag, attrs, children) {
        var node = document.createElement(tag);
        if (attrs) {
            Object.keys(attrs).forEach(function (k) {
                var v = attrs[k];
                if (v === null || v === undefined || v === false) return;
                if (k === 'className') {
                    node.className = v;
                } else if (k === 'text') {
                    node.textContent = v;
                } else if (k.indexOf('on') === 0 && typeof v === 'function') {
                    node.addEventListener(k.slice(2).toLowerCase(), v);
                } else if (v === true) {
                    node.setAttribute(k, '');
                } else {
                    node.setAttribute(k, String(v));
                }
            });
        }
        if (children) {
            for (var i = 0; i < children.length; i++) {
                var c = children[i];
                if (c === null || c === undefined || c === false) continue;
                node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
            }
        }
        return node;
    }

    async function refreshStatus(serverId, silent) {
        try {
            var data = await apiRequest(serverId, 'GET', '');
            if (activeServerId !== serverId) return;
            var nextKey = JSON.stringify(data);
            var changed = nextKey !== lastStateKey;
            currentState = data;
            if (!silent || changed) {
                var isEditingSecret =
                    document.activeElement && document.activeElement.id === 'ptero-playit-secret-input';
                if (!silent || !isEditingSecret) {
                    lastStateKey = nextKey;
                    renderView();
                }
            }
        } catch (err) {
            if (!silent && activeServerId === serverId) {
                bannerMessage = { type: 'error', text: err.message || 'Failed to load Playit.gg status.' };
                renderView();
            }
        }
    }

    async function runAction(actionName, method, suffix, body, successMsg) {
        if (!activeServerId || busyAction) return;
        var sid = activeServerId;
        busyAction = actionName;
        bannerMessage = null;
        renderView();
        try {
            var data = await apiRequest(sid, method, suffix, body);
            if (activeServerId !== sid) return;
            currentState = data;
            lastStateKey = JSON.stringify(data);
            if (actionName === 'secret' || actionName === 'secret-start') {
                secretInputValue = '';
            }
            if (successMsg) {
                bannerMessage = { type: 'success', text: successMsg };
            }
        } catch (err) {
            if (activeServerId !== sid) return;
            bannerMessage = { type: 'error', text: err.message || 'Action failed.' };
        } finally {
            busyAction = null;
            renderView();
        }
    }

    async function startMinecraftServer() {
        if (!activeServerId || busyAction) return;
        var sid = activeServerId;
        busyAction = 'start-mc';
        bannerMessage = null;
        renderView();
        try {
            var headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
            var csrf = getCsrfToken();
            if (csrf) {
                headers['X-XSRF-TOKEN'] = csrf;
                headers['X-CSRF-TOKEN'] = csrf;
            }
            var res = await fetch('/api/client/servers/' + encodeURIComponent(sid) + '/power', {
                method: 'POST',
                credentials: 'same-origin',
                headers: headers,
                body: JSON.stringify({ signal: 'start' }),
            });
            if (!res.ok) {
                throw new Error('Could not start Minecraft server (HTTP ' + res.status + ').');
            }
            bannerMessage = {
                type: 'success',
                text: 'Minecraft server start signal sent! Wait a few seconds for port ' + (currentState ? currentState.localPort : 25565) + ' to finish booting, then join via Playit.gg.',
            };
            await refreshStatus(sid, false);
        } catch (err) {
            if (activeServerId !== sid) return;
            bannerMessage = { type: 'error', text: err.message || 'Failed to start Minecraft server.' };
        } finally {
            busyAction = null;
            renderView();
        }
    }

    function renderView() {
        var root = document.getElementById(ROOT_ID);
        if (!root) return;

        var prevScrollLogs = null;
        var existingLogs = root.querySelector('.ptero-playit-logs');
        if (existingLogs) {
            var nearBottom = existingLogs.scrollHeight - existingLogs.scrollTop - existingLogs.clientHeight < 36;
            prevScrollLogs = nearBottom ? 'bottom' : existingLogs.scrollTop;
        }

        while (root.firstChild) root.removeChild(root.firstChild);

        var wrap = el('main', { className: 'ptero-playit-wrap', 'aria-label': 'Playit.gg Tunnel Manager' });

        if (!currentState) {
            wrap.appendChild(
                el('div', { className: 'ptero-playit-hero' }, [
                    el('div', null, [
                        el('h1', { className: 'ptero-playit-title', text: 'Playit.gg Dedicated Tunnel' }),
                        el('p', { className: 'ptero-playit-sub', text: 'Loading dedicated PM2 tunnel status...' }),
                    ]),
                ])
            );
            root.appendChild(wrap);
            return;
        }

        var st = currentState;
        var isRunning = st.status === 'online' || st.status === 'waiting_claim' || st.status === 'starting';

        // 1. Header / Power Actions
        var heroLeft = el('div', { className: 'ptero-playit-hero-info' }, [
            el('div', { className: 'ptero-playit-title-row' }, [
                el('h1', { className: 'ptero-playit-title', text: 'Playit.gg Dedicated Tunnel' }),
                el('span', {
                    className: 'ptero-playit-badge ' + st.status,
                    text: statusLabel(st.status, st.runner),
                }),
                el('span', {
                    className: 'ptero-playit-runner-chip',
                    text: st.pm2Available ? 'PM2: ' + st.pm2AppName : 'Process: ' + st.pm2AppName,
                }),
            ]),
            el('p', {
                className: 'ptero-playit-sub',
                text: 'Dedicated Playit.gg tunnel agent isolated to this server so players connect smoothly without plugin conflicts.',
            }),
        ]);

        var heroActions = el('div', { className: 'ptero-playit-actions' }, [
            el('button', {
                type: 'button',
                className: 'ptero-playit-btn ' + (isRunning ? 'secondary' : 'success'),
                disabled: Boolean(busyAction) || isRunning,
                text: busyAction === 'start' ? 'Starting...' : 'Start Playit.gg',
                onClick: function () {
                    runAction('start', 'POST', '/start', undefined, 'Playit.gg dedicated agent started.');
                },
            }),
            el('button', {
                type: 'button',
                className: 'ptero-playit-btn primary',
                disabled: Boolean(busyAction),
                text: busyAction === 'restart' ? 'Restarting...' : 'Restart',
                onClick: function () {
                    runAction('restart', 'POST', '/restart', undefined, 'Playit.gg agent restarted.');
                },
            }),
            el('button', {
                type: 'button',
                className: 'ptero-playit-btn danger',
                disabled: Boolean(busyAction) || !isRunning,
                text: busyAction === 'stop' ? 'Stopping...' : 'Stop',
                onClick: function () {
                    runAction('stop', 'POST', '/stop', undefined, 'Playit.gg agent stopped.');
                },
            }),
            el('button', {
                type: 'button',
                className: 'ptero-playit-btn secondary',
                disabled: Boolean(busyAction),
                text: busyAction === 'reset' ? 'Resetting...' : 'Reset Agent',
                onClick: function () {
                    runAction(
                        'reset',
                        'POST',
                        '/reset',
                        undefined,
                        'Playit.gg agent secret cleared. Click Start Playit.gg to generate a new Claim link.'
                    );
                },
            }),
        ]);

        wrap.appendChild(el('section', { className: 'ptero-playit-hero' }, [heroLeft, heroActions]));

        // Feedback Banner
        if (bannerMessage) {
            wrap.appendChild(
                el('div', { className: 'ptero-playit-alert ' + bannerMessage.type, role: 'status' }, [
                    el('span', { text: bannerMessage.text }),
                    el('button', {
                        type: 'button',
                        className: 'ptero-playit-btn secondary',
                        text: 'Dismiss',
                        onClick: function () {
                            bannerMessage = null;
                            renderView();
                        },
                    }),
                ])
            );
        } else if (st.lastError) {
            wrap.appendChild(
                el('div', { className: 'ptero-playit-alert error', role: 'alert' }, [
                    el('span', { text: 'Agent Notice: ' + st.lastError }),
                ])
            );
        }

        // Local Minecraft Server Reachability Warning (when Playit tunnel is online but MC server isn't listening)
        if (st.status === 'online' && !st.localPortListening) {
            var mcIsStarting = st.minecraftStatus === 'starting';
            wrap.appendChild(
                el('div', { className: 'ptero-playit-alert ' + (mcIsStarting ? 'info' : 'warn'), role: 'alert' }, [
                    el('span', {
                        text: mcIsStarting
                            ? 'Playit.gg tunnel is connected! Waiting for your Minecraft server to finish booting on ' +
                              st.localTarget +
                              '...'
                            : 'Playit.gg tunnel is connected, but your Minecraft server is Offline (nothing is listening on ' +
                              st.localTarget +
                              '). Start your Minecraft server so players can ping and join.',
                    }),
                    el('div', { className: 'ptero-playit-actions' }, [
                        !mcIsStarting &&
                            el('button', {
                                type: 'button',
                                className: 'ptero-playit-btn success',
                                disabled: Boolean(busyAction),
                                text: busyAction === 'start-mc' ? 'Starting Server...' : 'Start Minecraft Server',
                                onClick: startMinecraftServer,
                            }),
                        el('a', {
                            href: '/server/' + activeServerId,
                            className: 'ptero-playit-btn secondary',
                            text: 'Open Console',
                            onClick: function (ev) {
                                if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                                ev.preventDefault();
                                var targetPath = '/server/' + activeServerId;
                                window.history.pushState({}, '', targetPath);
                                window.dispatchEvent(new PopStateEvent('popstate'));
                                syncUi();
                            },
                        }),
                    ]),
                ])
            );
        }

        // 2. Claim Banner (when agent needs claiming)
        if (isSafeClaimUrl(st.claimUrl)) {
            wrap.appendChild(
                el('section', { className: 'ptero-playit-claim' }, [
                    el('h2', { text: 'Claim Your Playit.gg Agent' }),
                    el('p', {
                        text:
                            'Open this claim link in your browser to link this dedicated PM2 agent to your Playit.gg account, then create a Minecraft Java tunnel pointing to ' +
                            st.localTarget +
                            '.',
                    }),
                    el('div', { className: 'ptero-playit-claim-row' }, [
                        el('code', { className: 'ptero-playit-code', text: st.claimUrl }),
                        el('a', {
                            href: st.claimUrl,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                            className: 'ptero-playit-btn primary',
                            text: 'Open Claim Link',
                        }),
                        el('button', {
                            type: 'button',
                            className: 'ptero-playit-btn secondary',
                            text: copyFeedbackKey === 'claim' ? 'Copied!' : 'Copy Claim URL',
                            onClick: function () {
                                copyText('claim', st.claimUrl);
                            },
                        }),
                    ]),
                ])
            );
        }

        // 3. Two-column main grid
        var grid = el('div', { className: 'ptero-playit-grid' });

        // Left Card: Local Minecraft Target & Detected Tunnels
        var leftBody = el('div', { className: 'ptero-playit-card-body' }, [
            el('div', { className: 'ptero-playit-target-box' }, [
                el('span', { className: 'ptero-playit-label', text: 'Local Minecraft Target:' }),
                el('code', { className: 'ptero-playit-code', text: st.localTarget }),
                el('button', {
                    type: 'button',
                    className: 'ptero-playit-btn secondary',
                    text: copyFeedbackKey === 'local' ? 'Copied!' : 'Copy Target',
                    onClick: function () {
                        copyText('local', st.localTarget);
                    },
                }),
            ]),
            el('p', {
                className: 'ptero-playit-hint',
                text:
                    'In your Playit.gg dashboard, set Local Address to 127.0.0.1 and Local Port to ' +
                    st.localPort +
                    '. Server properties keep server-ip blank automatically so connections forward cleanly.',
            }),
        ]);

        if (st.tunnels && st.tunnels.length > 0) {
            var tunnelList = el('div', { className: 'ptero-playit-tunnel-list' });
            st.tunnels.forEach(function (host, idx) {
                var key = 'tunnel-' + idx;
                tunnelList.appendChild(
                    el('div', { className: 'ptero-playit-tunnel-item' }, [
                        el('code', { className: 'ptero-playit-v', text: host }),
                        el('button', {
                            type: 'button',
                            className: 'ptero-playit-btn secondary',
                            text: copyFeedbackKey === key ? 'Copied!' : 'Copy Address',
                            onClick: function () {
                                copyText(key, host);
                            },
                        }),
                    ])
                );
            });
            leftBody.appendChild(tunnelList);
        }

        var mcHealthText = st.localPortListening
            ? 'Online — Listening on ' + st.localTarget
            : st.minecraftStatus === 'starting'
              ? 'Starting — Waiting for port ' + st.localPort + '...'
              : 'Offline — Not listening on ' + st.localTarget;

        var kv = el('div', { className: 'ptero-playit-kv', style: 'margin-top:1rem;' }, [
            el('span', { className: 'ptero-playit-k', text: 'Minecraft Server' }),
            el('span', {
                className: 'ptero-playit-v ' + (st.localPortListening ? 'ptero-playit-state-ok' : 'ptero-playit-state-warn'),
                text: mcHealthText,
            }),
            el('span', { className: 'ptero-playit-k', text: 'Process Manager' }),
            el('span', {
                className: 'ptero-playit-v',
                text: st.pm2Available ? 'PM2 (' + st.pm2AppName + ')' : 'Built-in Managed Fallback (PM2 not installed)',
            }),
            el('span', { className: 'ptero-playit-k', text: 'Playit Binary' }),
            el('span', {
                className: 'ptero-playit-v',
                text: st.binaryInstalled
                    ? (st.binaryVersion || 'Installed') + ' (' + st.binaryPath + ')'
                    : 'Not installed yet (auto-downloads on Start)',
            }),
            el('span', { className: 'ptero-playit-k', text: 'PID / Uptime' }),
            el('span', {
                className: 'ptero-playit-v',
                text: (st.pid ? 'PID ' + st.pid : '—') + ' · ' + formatUptime(st.uptimeMs),
            }),
            el('span', { className: 'ptero-playit-k', text: 'Secret Status' }),
            el('span', {
                className: 'ptero-playit-v',
                text: st.secretConfigured
                    ? 'Configured' + (st.tunnelCount > 0 ? ' · ' + st.tunnelCount + ' active tunnel(s)' : ' (isolated playit.toml)')
                    : 'Not claimed yet (Start to generate Claim link)',
            }),
        ]);
        leftBody.appendChild(kv);

        if (!st.binaryInstalled) {
            leftBody.appendChild(
                el('div', { style: 'margin-top:.9rem;' }, [
                    el('button', {
                        type: 'button',
                        className: 'ptero-playit-btn secondary',
                        disabled: Boolean(busyAction),
                        text: busyAction === 'install' ? 'Downloading playit-cli...' : 'Install Playit.gg Binary Now',
                        onClick: function () {
                            runAction('install', 'POST', '/install', undefined, 'Playit.gg CLI binary installed and verified.');
                        },
                    }),
                ])
            );
        }

        grid.appendChild(
            el('section', { className: 'ptero-playit-card' }, [
                el('div', { className: 'ptero-playit-card-head' }, [
                    el('h2', { text: 'Connection & PM2 Runtime' }),
                ]),
                leftBody,
            ])
        );

        // Right Card: Optional Secret Key Config
        var secretInput = el('input', {
            id: 'ptero-playit-secret-input',
            type: 'password',
            autocomplete: 'off',
            className: 'ptero-playit-input',
            placeholder: st.secretConfigured
                ? 'Secret already saved — paste a new key only to replace it'
                : 'Paste Playit.gg agent secret key (optional)',
            value: secretInputValue,
            onInput: function (e) {
                secretInputValue = e.target.value;
            },
            onBlur: function () {
                if (currentState && JSON.stringify(currentState) !== lastStateKey) {
                    lastStateKey = JSON.stringify(currentState);
                    renderView();
                }
            },
        });

        var secretForm = el(
            'form',
            {
                onSubmit: function (e) {
                    e.preventDefault();
                    runAction(
                        'secret-start',
                        'PUT',
                        '/secret',
                        { secret_key: secretInputValue, auto_start: true },
                        'Playit.gg secret key saved and agent restarted.'
                    );
                },
            },
            [
                el('label', {
                    for: 'ptero-playit-secret-input',
                    className: 'ptero-playit-label',
                    text: 'Playit.gg Agent Secret Key (Optional)',
                }),
                secretInput,
                el('div', { className: 'ptero-playit-actions' }, [
                    el('button', {
                        type: 'submit',
                        className: 'ptero-playit-btn primary',
                        disabled: Boolean(busyAction),
                        text: busyAction === 'secret-start' ? 'Connecting...' : 'Save & Start PM2',
                    }),
                    el('button', {
                        type: 'button',
                        className: 'ptero-playit-btn secondary',
                        disabled: Boolean(busyAction),
                        text: busyAction === 'secret' ? 'Saving...' : 'Save Key Only',
                        onClick: function () {
                            runAction(
                                'secret',
                                'PUT',
                                '/secret',
                                { secret_key: secretInputValue, auto_start: false },
                                'Playit.gg secret key saved for this server.'
                            );
                        },
                    }),
                ]),
                el('p', {
                    className: 'ptero-playit-hint',
                    text: 'Leave blank to use automatic Claim Link setup. Each server keeps its own isolated secret file so multiple servers never interfere.',
                }),
            ]
        );

        grid.appendChild(
            el('section', { className: 'ptero-playit-card' }, [
                el('div', { className: 'ptero-playit-card-head' }, [
                    el('h2', { text: 'Agent Secret Key' }),
                ]),
                el('div', { className: 'ptero-playit-card-body' }, [secretForm]),
            ])
        );

        wrap.appendChild(grid);

        // 4. Live Agent Logs Card
        var logText =
            st.logs && st.logs.length > 0
                ? st.logs.join('\n')
                : 'No Playit.gg agent logs yet. Click "Start Playit.gg" above to launch the dedicated PM2 tunnel and generate your Claim link.';

        var logsPre = el('pre', { className: 'ptero-playit-logs', text: logText });
        wrap.appendChild(
            el('section', { className: 'ptero-playit-card' }, [
                el('div', { className: 'ptero-playit-card-head' }, [
                    el('h2', { text: 'Live Playit.gg PM2 Logs' }),
                    el('button', {
                        type: 'button',
                        className: 'ptero-playit-btn secondary',
                        text: 'Refresh Logs',
                        onClick: function () {
                            if (activeServerId) refreshStatus(activeServerId, false);
                        },
                    }),
                ]),
                logsPre,
            ])
        );

        root.appendChild(wrap);

        if (prevScrollLogs === 'bottom' || prevScrollLogs === null) {
            logsPre.scrollTop = logsPre.scrollHeight;
        } else {
            logsPre.scrollTop = prevScrollLogs;
        }
    }

    function findSubNavContext(serverId) {
        var settingsLink = document.querySelector('#app a[href="/server/' + serverId + '/settings"]');
        if (!settingsLink || !settingsLink.parentElement) return null;
        var navInner = settingsLink.parentElement;
        var subNavWrapper = navInner.parentElement;
        if (!subNavWrapper) return null;
        return { settingsLink: settingsLink, navInner: navInner, subNavWrapper: subNavWrapper };
    }

    function ensurePlayitTab(serverId, isPlayitRoute) {
        var ctx = findSubNavContext(serverId);
        if (!ctx) return null;

        var existing = ctx.navInner.querySelector('a[' + TAB_ATTR + '="1"]');
        var targetHref = '/server/' + serverId + '/playit';

        if (!existing) {
            existing = document.createElement('a');
            existing.setAttribute(TAB_ATTR, '1');
            existing.textContent = 'Playit.gg';
            existing.addEventListener('click', function (ev) {
                if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                ev.preventDefault();
                if (window.location.pathname !== targetHref) {
                    window.history.pushState({}, '', targetHref);
                    window.dispatchEvent(new PopStateEvent('popstate'));
                }
                syncUi();
            });
            // Place directly next to Settings
            ctx.settingsLink.insertAdjacentElement('afterend', existing);
        }

        if (existing.getAttribute('href') !== targetHref) {
            existing.setAttribute('href', targetHref);
        }

        if (isPlayitRoute) {
            existing.classList.add('active');
        } else {
            existing.classList.remove('active');
        }

        return ctx;
    }

    function restoreReactSiblings() {
        var hidden = document.querySelectorAll('[' + HIDDEN_ATTR + '="1"]');
        for (var i = 0; i < hidden.length; i++) {
            hidden[i].style.display = '';
            hidden[i].removeAttribute(HIDDEN_ATTR);
        }
    }

    function unmountPlayitPage() {
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        activeServerId = null;
        currentState = null;
        lastStateKey = null;
        busyAction = null;
        bannerMessage = null;
        var existingRoot = document.getElementById(ROOT_ID);
        if (existingRoot && existingRoot.parentElement) {
            existingRoot.parentElement.removeChild(existingRoot);
        }
        restoreReactSiblings();
    }

    function mountPlayitPage(serverId, subNavWrapper) {
        injectStyles();
        if (document.title && document.title.indexOf('Playit.gg') === -1) {
            var baseTitle = document.title.split('|')[0].trim();
            document.title = (baseTitle ? baseTitle + ' | ' : '') + 'Playit.gg';
        }

        // Hide any React content rendered after SubNavigation (such as React Router's 404 screen on /playit)
        var sibling = subNavWrapper.nextElementSibling;
        while (sibling) {
            if (sibling.id !== ROOT_ID) {
                if (sibling.getAttribute(HIDDEN_ATTR) !== '1') {
                    sibling.setAttribute(HIDDEN_ATTR, '1');
                    sibling.style.display = 'none';
                }
            }
            sibling = sibling.nextElementSibling;
        }

        var root = document.getElementById(ROOT_ID);
        if (!root) {
            root = document.createElement('div');
            root.id = ROOT_ID;
            subNavWrapper.insertAdjacentElement('afterend', root);
        }

        if (activeServerId !== serverId) {
            activeServerId = serverId;
            currentState = null;
            lastStateKey = null;
            bannerMessage = null;
            busyAction = null;
            secretInputValue = '';
            renderView();
            refreshStatus(serverId, false);
            if (pollTimer) clearInterval(pollTimer);
            pollTimer = setInterval(function () {
                if (activeServerId && !busyAction) {
                    refreshStatus(activeServerId, true);
                }
            }, POLL_INTERVAL_MS);
        }
    }

    function syncUi() {
        var parsed = parseServerRoute(window.location.pathname);
        if (!parsed) {
            unmountPlayitPage();
            return;
        }

        injectStyles();
        var ctx = ensurePlayitTab(parsed.serverId, parsed.isPlayit);
        if (!ctx) return;

        if (parsed.isPlayit) {
            mountPlayitPage(parsed.serverId, ctx.subNavWrapper);
        } else if (activeServerId !== null) {
            unmountPlayitPage();
        }
    }

    function scheduleSync() {
        if (observerTimer) return;
        observerTimer = setTimeout(function () {
            observerTimer = null;
            syncUi();
        }, 40);
    }

    // Hook history API so React Router transitions immediately sync the Playit.gg tab & view
    var origPushState = window.history.pushState;
    window.history.pushState = function () {
        var ret = origPushState.apply(this, arguments);
        scheduleSync();
        return ret;
    };
    var origReplaceState = window.history.replaceState;
    window.history.replaceState = function () {
        var ret = origReplaceState.apply(this, arguments);
        scheduleSync();
        return ret;
    };
    window.addEventListener('popstate', scheduleSync);

    function startObserver() {
        var appEl = document.getElementById('app');
        if (!appEl) return;
        var observer = new MutationObserver(scheduleSync);
        observer.observe(appEl, { childList: true, subtree: true });
        syncUi();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startObserver);
    } else {
        startObserver();
    }
})();

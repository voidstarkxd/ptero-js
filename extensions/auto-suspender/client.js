(function () {
    if (window.location.pathname.startsWith('/auth')) return;

    fetch('/ext/auto-suspender/api/my-status', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
            if (!data || !Array.isArray(data.servers)) return;
            var suspended = data.servers.filter(function (s) { return s.status === 'suspended'; });
            if (suspended.length === 0) return;

            var names = suspended.map(function (s) { return s.name; }).join(', ');
            var reason = suspended[0].suspend_reason || 'Server Suspended — Contact Admin / Renew';

            var bar = document.createElement('div');
            bar.id = 'ptero-autosuspend-banner';
            bar.innerHTML =
                '<div><span class="as-badge">Suspended</span> ' +
                '<strong>' + names.replace(/</g, '&lt;') + '</strong>: ' +
                reason.replace(/</g, '&lt;') + '</div>' +
                '<button type="button" style="background:transparent;border:none;color:#fff;font-size:16px;cursor:pointer;" aria-label="Dismiss">&times;</button>';

            bar.querySelector('button').addEventListener('click', function () {
                bar.remove();
            });
            document.body.prepend(bar);
        })
        .catch(function () {});
})();

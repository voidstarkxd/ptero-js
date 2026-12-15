(function () {
    if (document.getElementById('ptero-announcement-banner')) return;
    fetch('/ext/announcement-banner/api/current', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
            if (!data || !data.ok || !data.message) return;
            var key = 'ptero_banner_dismissed_' + data.message.slice(0, 40);
            if (data.dismissible && sessionStorage.getItem(key) === '1') return;

            var bar = document.createElement('div');
            bar.id = 'ptero-announcement-banner';
            bar.className = 'ptero-announcement-banner level-' + (data.level || 'info');

            var text = document.createElement('span');
            text.textContent = data.message;
            bar.appendChild(text);

            if (data.dismissible) {
                var btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'ptero-announcement-dismiss';
                btn.textContent = 'Dismiss';
                btn.addEventListener('click', function () {
                    sessionStorage.setItem(key, '1');
                    bar.remove();
                });
                bar.appendChild(btn);
            }

            document.body.insertBefore(bar, document.body.firstChild);
        })
        .catch(function () {});
})();

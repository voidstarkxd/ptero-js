(function () {
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/ext/theme-pack/api/theme.css?v=' + Date.now();
    document.head.appendChild(link);

    fetch('/ext/theme-pack/api/config')
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (cfg) {
            if (!cfg || !cfg.logoUrl) return;
            var applyLogo = function () {
                document.querySelectorAll('img[src*="pterodactyl.svg"]').forEach(function (img) {
                    img.src = cfg.logoUrl;
                });
            };
            applyLogo();
            setTimeout(applyLogo, 800);
        })
        .catch(function () {});
})();

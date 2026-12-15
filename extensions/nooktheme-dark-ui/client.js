(function () {
    if (document.getElementById('ptero-nooktheme-dark-ui-badge')) return;
    document.documentElement.setAttribute('data-nook-dark', '1');
    var badge = document.createElement('div');
    badge.id = 'ptero-nooktheme-dark-ui-badge';
    badge.className = 'ptero-nook-badge';
    badge.textContent = 'NookTheme Dark UI';
    document.body.appendChild(badge);
})();

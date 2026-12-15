(function () {
    if (!window.PterodactylUser) return;
    if (document.getElementById('ptero-stats-widget')) return;

    var widget = document.createElement('div');
    widget.id = 'ptero-stats-widget';
    widget.className = 'ptero-stats-widget';
    widget.innerHTML =
        '<div class="ptero-stats-header" id="pteroStatsToggle">' +
        '<span>Node Resource Stats</span>' +
        '<span id="pteroStatsChevron">&#9662;</span>' +
        '</div>' +
        '<div class="ptero-stats-body">' +
        '<div class="ptero-stats-cell"><div class="ptero-stats-label">RAM Used</div><div class="ptero-stats-value" id="pteroStatRam">--</div></div>' +
        '<div class="ptero-stats-cell"><div class="ptero-stats-label">CPU Load</div><div class="ptero-stats-value" id="pteroStatCpu">--</div></div>' +
        '<div class="ptero-stats-cell"><div class="ptero-stats-label">Nodes</div><div class="ptero-stats-value" id="pteroStatNodes">--</div></div>' +
        '<div class="ptero-stats-cell"><div class="ptero-stats-label">Servers</div><div class="ptero-stats-value" id="pteroStatServers">--</div></div>' +
        '</div>';

    document.body.appendChild(widget);

    var toggle = document.getElementById('pteroStatsToggle');
    var chevron = document.getElementById('pteroStatsChevron');
    if (toggle) {
        toggle.addEventListener('click', function () {
            var collapsed = widget.classList.toggle('is-collapsed');
            if (chevron) chevron.innerHTML = collapsed ? '&#9656;' : '&#9662;';
        });
    }

    function refreshStats() {
        fetch('/ext/server-stats-widget/api/summary', { credentials: 'same-origin' })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (d) {
                if (!d || !d.ok) return;
                var ram = document.getElementById('pteroStatRam');
                var cpu = document.getElementById('pteroStatCpu');
                var nodes = document.getElementById('pteroStatNodes');
                var servers = document.getElementById('pteroStatServers');
                if (ram) ram.textContent = d.memoryUsedMb + ' / ' + d.memoryTotalMb + ' MB (' + d.memoryPct + '%)';
                if (cpu) cpu.textContent = d.load1m + ' (' + d.cpuCores + 'c)';
                if (nodes) nodes.textContent = String(d.nodesTotal);
                if (servers) servers.textContent = String(d.serversTotal);
            })
            .catch(function () {});
    }

    refreshStats();
    setInterval(refreshStats, 15000);
})();

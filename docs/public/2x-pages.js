const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

async function renderPlugins() {
  const grid = document.querySelector("#plugin-grid");
  const search = document.querySelector("#plugin-search");
  const category = document.querySelector("#plugin-category");
  const count = document.querySelector("#plugin-count");
  if (!grid || !search || !category) return;

  const plugins = await fetch("/plugins.json").then((response) => response.json()).catch(() => []);
  const categories = [...new Set(plugins.map((plugin) => plugin.category).filter(Boolean))].sort();
  category.innerHTML = '<option value="">All categories</option>' + categories.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");

  const draw = () => {
    const query = search.value.trim().toLowerCase();
    const selected = category.value;
    const visible = plugins.filter((plugin) => {
      const text = `${plugin.name} ${plugin.summary || ""} ${plugin.category || ""}`.toLowerCase();
      return (!query || text.includes(query)) && (!selected || plugin.category === selected);
    });
    count.textContent = `${visible.length} of ${plugins.length} plugins shown`;
    grid.innerHTML = visible.map((plugin) => `<article class="card"><div class="card-tag">${escapeHtml(plugin.category || "Plugin")}</div><h3>${escapeHtml(plugin.name)}</h3><p>${escapeHtml(plugin.summary || "Framework-aware reachability support from the Core source tree.")}</p><div class="card-footer"><span>v${escapeHtml(plugin.version || "current")}</span><a href="${escapeHtml(plugin.source || "https://github.com/optiprune/core")}" target="_blank" rel="noreferrer">View source ↗</a></div></article>`).join("") || '<div class="empty"><strong>No matching plugins</strong><p>Try a different search term or category.</p></div>';
  };
  search.addEventListener("input", draw);
  category.addEventListener("change", draw);
  draw();
}

if (document.body.dataset.page === "plugins") renderPlugins();

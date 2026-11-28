// Shared helpers for Verso l'Alto pages: talk to the /api, know who's signed in.
(() => {
  async function api(path, opts = {}) {
    const init = { method: opts.method || "GET", credentials: "same-origin", headers: {} };
    if (opts.body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    let res;
    try { res = await fetch(path, init); } catch (e) { throw { status: 0, error: "Can't reach the server. Check your connection." }; }
    let data = null;
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) throw { status: res.status, error: (data && data.error) || "Something went wrong." };
    return data;
  }
  let mePromise = null;
  const me = (fresh) => {
    if (fresh || !mePromise) mePromise = api("/api/me").catch(() => ({ user: null, offline: true }));
    return mePromise;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const localDate = (d = new Date()) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  window.VLA = { api, me, esc, localDate };
})();

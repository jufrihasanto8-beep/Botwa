/* ══════════════════════════════════════════
   Percakapan CRM = halaman Percakapan biasa (dashboard.html) dengan ?mode=crm.
   Inbox cuma berisi customer yang paketnya sudah sampai (data dari crm-data.js),
   tiap chat dikasih label H+ dan perkiraan habis, plus pilihan filter fase.
   Panel chat, kirim pesan, ambil alih, dll tetap punya dashboard.html.
   Hanya membaca data; tidak mengirim apa pun.
══════════════════════════════════════════ */
(function () {
  const aktif = new URLSearchParams(location.search).get('mode') === 'crm';
  const RELOAD_MS = 5 * 60 * 1000;

  let byCustProd = null;   // "customer_id|product_id" -> baris CRM
  let loadedAt = 0, loading = null;
  let fase = 'semua';
  let rowOfConv = {};

  async function ensureData() {
    if (byCustProd && Date.now() - loadedAt < RELOAD_MS) return;
    if (!loading) {
      loading = (async () => {
        const uid = Auth.getUser()?.id;
        const d = await window.CRMData.load(uid);
        const m = {};
        d.rows.forEach(r => { m[(r.customer_id || '') + '|' + (r.product_id || '')] = r; });
        byCustProd = m; loadedAt = Date.now();
      })().finally(() => { loading = null; });
    }
    await loading;
  }

  function cocokFase(r) {
    if (fase === 'semua') return true;
    if (fase === 'sudah_repeat') return r.sudah_repeat;
    return r.fase === fase;
  }

  async function filter(convs) {
    try { await ensureData(); } catch (e) { console.error('[CRM] gagal memuat data:', e); return []; }
    rowOfConv = {};
    const out = convs.filter(c => {
      const r = byCustProd[(c.customer_id || '') + '|' + (c.product_id || '')];
      if (!r || !cocokFase(r)) return false;
      rowOfConv[c.id] = r;
      return true;
    });
    api.count = out.length;
    const cnt = document.getElementById('inbox-count');
    if (cnt) cnt.textContent = out.length;
    return out;
  }

  function tag(convId) {
    const r = rowOfConv[convId];
    if (!r) return '';
    const f = window.CRMData.FASE_LABEL[r.fase];
    let teks = f.t;
    if (r.habis_at && r.fase !== 'repeat_jalan') {
      teks += r.sisa_hari < 0 ? ` · lewat ${-r.sisa_hari} hr` : ` · ${r.sisa_hari} hr lagi`;
    }
    return `<span class="ctag" style="background:rgba(148,163,184,.12);color:#cbd5e1">📦 H+${r.hari_sejak}</span>` +
           `<span class="ctag" style="background:${f.b};color:${f.c}">${teks}</span>`;
  }

  function setupUI() {
    document.title = 'Adsy CS — Percakapan CRM';
    const h1 = document.querySelector('#top-header h1');
    if (h1) h1.textContent = 'Percakapan CRM';
    const stats = document.getElementById('stats-row');
    if (stats) stats.style.display = 'none';
    // Filter tanggal lead tidak berlaku di CRM (chat-nya sudah lama); tombolnya disembunyikan
    const drp = document.querySelector('.drp-wrap');
    if (drp) drp.style.display = 'none';
    // Percakapan biasa jangan ikut ditandai aktif; menu CRM yang aktif
    document.querySelectorAll('#sidebar .sb-item.active').forEach(el => {
      if (!el.closest('.sb-crm')) el.classList.remove('active');
    });
    const hdr = document.querySelector('#inbox .inbox-header');
    if (hdr && !document.getElementById('crm-fase')) {
      const sel = document.createElement('select');
      sel.id = 'crm-fase';
      sel.title = 'Filter customer CRM';
      sel.style.cssText = 'background:transparent;border:1px solid rgba(148,163,184,.25);color:inherit;border-radius:6px;font-size:11px;padding:3px 6px;max-width:130px';
      sel.innerHTML = [
        ['semua', 'Semua sampai'], ['akan_habis', 'Akan habis'], ['sudah_habis', 'Sudah habis'],
        ['masih_pakai', 'Masih pakai'], ['repeat_jalan', 'Repeat jalan'], ['sudah_repeat', 'Pernah repeat'],
        ['durasi_kosong', 'Durasi kosong'],
      ].map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
      sel.onchange = () => { fase = sel.value; if (typeof window.renderInbox === 'function') window.renderInbox(); };
      const btn = hdr.querySelector('.inbox-filter-btn');
      if (btn) btn.replaceWith(sel); else hdr.appendChild(sel);
    }
  }

  const api = { aktif, filter, tag, count: 0 };
  window.CrmInbox = api;

  if (aktif) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupUI);
    else setupUI();
    // Sidebar CRM disisipkan app.js setelah DOM siap; rapikan tanda aktif sekali lagi
    setTimeout(setupUI, 300);
  }
})();

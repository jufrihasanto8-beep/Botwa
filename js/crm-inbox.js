/* ══════════════════════════════════════════
   Percakapan CRM = halaman Percakapan biasa (dashboard.html) dengan ?mode=crm.
   - Inbox cuma berisi customer yang paketnya sudah sampai (data dari crm-data.js),
     tiap chat SATU label: "H+3 · habis 12 hari · COD", warnanya ikut status.
   - Produk yang durasi konsumsinya kosong: satu catatan di atas inbox.
   - Panel kanan: "Info Repeat Order" menggantikan Deteksi Customer + SLA.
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
  let tanpaDurasi = [];    // nama produk yang durasi konsumsinya kosong

  const WARNA = {
    hijau:  { c: '#22c55e', b: 'rgba(34,197,94,.13)' },
    kuning: { c: '#f59e0b', b: 'rgba(245,158,11,.15)' },
    merah:  { c: '#ef4444', b: 'rgba(239,68,68,.13)' },
    ungu:   { c: '#a78bfa', b: 'rgba(167,139,250,.15)' },
    abu:    { c: '#94a3b8', b: 'rgba(148,163,184,.14)' },
  };

  function esc(s) { return (s == null ? '' : String(s)).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function rp(n) { return 'Rp ' + Number(n || 0).toLocaleString('id-ID'); }
  function tgl(d) { return d ? new Date(d).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' }) : '-'; }
  function tglJam(d) { return d ? new Date(d).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }) : '-'; }
  function metodeTeks(m) { m = (m || '').toLowerCase(); return m === 'cod' ? 'COD' : m === 'transfer' ? 'Transfer' : (m ? m.toUpperCase() : ''); }
  function metodeSingkat(m) { m = (m || '').toLowerCase(); return m === 'cod' ? 'COD' : m === 'transfer' ? 'TF' : ''; }

  function warnaRow(r) {
    if (r.sudah_repeat || r.fase === 'repeat_jalan') return WARNA.ungu;
    if (r.fase === 'akan_habis') return WARNA.kuning;
    if (r.fase === 'sudah_habis') return WARNA.merah;
    if (r.fase === 'masih_pakai') return WARNA.hijau;
    return WARNA.abu;
  }

  async function ensureData() {
    if (byCustProd && Date.now() - loadedAt < RELOAD_MS) return;
    if (!loading) {
      loading = (async () => {
        const uid = Auth.getUser()?.id;
        const d = await window.CRMData.load(uid);
        const m = {};
        d.rows.forEach(r => { m[(r.customer_id || '') + '|' + (r.product_id || '')] = r; });
        byCustProd = m; loadedAt = Date.now();
        tanpaDurasi = [...new Set(d.rows.filter(r => !r.durasi).map(r => r.produk))];
      })().finally(() => { loading = null; });
    }
    await loading;
  }

  // Tab status di bar atas (menggantikan tab Semua/Eskalasi/Live/Closing/Bermasalah)
  const TABS = [
    ['semua', 'Semua'], ['akan_habis', 'Akan habis'], ['sudah_habis', 'Sudah habis'],
    ['masih_pakai', 'Masih pakai'], ['repeat', 'Repeat'],
  ];
  function cocokFase(r, f) {
    f = f || fase;
    if (f === 'semua') return true;
    if (f === 'repeat') return r.sudah_repeat || r.fase === 'repeat_jalan';
    return r.fase === f;
  }

  function renderBanner() {
    const list = document.getElementById('conv-list');
    if (!list) return;
    let b = document.getElementById('crm-banner');
    if (!tanpaDurasi.length) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('div');
      b.id = 'crm-banner';
      b.style.cssText = 'margin:8px 10px 4px;padding:8px 10px;border-radius:8px;font-size:11px;line-height:1.45;background:rgba(245,158,11,.1);border:1px solid rgba(245,158,11,.25);color:#d97706';
      list.parentNode.insertBefore(b, list);
    }
    b.innerHTML = `Durasi konsumsi belum diisi untuk <b>${tanpaDurasi.map(esc).join(', ')}</b>, jadi perkiraan habisnya belum muncul. Isi di <a href="products.html" style="color:inherit;text-decoration:underline">Katalog &amp; SOP</a>.`;
  }

  async function filter(convs) {
    try { await ensureData(); } catch (e) { console.error('[CRM] gagal memuat data:', e); return []; }
    renderBanner();
    rowOfConv = {};
    const semua = [];
    convs.forEach(c => {
      const r = byCustProd[(c.customer_id || '') + '|' + (c.product_id || '')];
      if (r) semua.push([c, r]);
    });
    // Angka di tab dihitung dari daftar CRM saja (bukan semua percakapan)
    TABS.forEach(([id]) => {
      const el = document.getElementById('crm-fn-' + id);
      if (el) el.textContent = semua.filter(([, r]) => cocokFase(r, id)).length;
    });
    const out = semua.filter(([, r]) => cocokFase(r)).map(([c, r]) => { rowOfConv[c.id] = r; return c; });
    api.count = out.length;
    const cnt = document.getElementById('inbox-count');
    if (cnt) cnt.textContent = out.length;
    return out;
  }

  // Satu label per chat: "H+3 · habis 12 hari · COD"
  function tag(convId) {
    const r = rowOfConv[convId];
    if (!r) return '';
    const parts = ['H+' + r.hari_sejak];
    if (r.fase === 'repeat_jalan') parts.push('repeat jalan');
    else if (r.sudah_repeat) parts.push('sudah repeat');
    else if (r.habis_at) parts.push(r.sisa_hari < 0 ? `habis lewat ${-r.sisa_hari} hari` : r.sisa_hari === 0 ? 'habis hari ini' : `habis ${r.sisa_hari} hari`);
    const m = metodeSingkat(r.metode);
    if (m) parts.push(m);
    const w = warnaRow(r);
    return `<span class="ctag" style="background:${w.b};color:${w.c};font-weight:600">${parts.join(' · ')}</span>`;
  }

  /* ── Panel kanan: Info Repeat Order ─────────────────────────── */
  async function sbGet(path) {
    const r = await fetch(`${window.SUPABASE_URL}/rest/v1/${path}`, {
      headers: { apikey: window.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + window.SUPABASE_ANON_KEY },
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  function varianHP(wa) {
    const n = String(wa || '').replace(/\D/g, '');
    if (!n) return [];
    const local = n.startsWith('62') ? n.slice(2) : n.startsWith('0') ? n.slice(1) : n;
    return [...new Set(['62' + local, '0' + local, '+62' + local])];
  }
  const RTS_TRACK = ['RTS', 'RETURN TO SHIPPER'];
  let panelSeq = 0;

  function kartu(judul, isi) {
    return `<div style="margin:10px 12px 0;padding:10px 12px;border-radius:10px;border:1px solid rgba(148,163,184,.18);background:rgba(148,163,184,.05)">
      <div style="font-size:10px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:#94a3b8;margin-bottom:6px">${judul}</div>${isi}</div>`;
  }
  function baris(label, nilai) {
    return `<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;padding:2px 0"><span style="color:#94a3b8">${label}</span><span style="text-align:right;font-weight:600">${nilai}</span></div>`;
  }

  async function panel(conv, cust) {
    const box = document.getElementById('crm-panel');
    if (!box || !conv) return;
    const seq = ++panelSeq;
    box.innerHTML = '<div style="padding:14px;font-size:12px;color:#94a3b8">Memuat info repeat order…</div>';

    try { await ensureData(); } catch (e) { /* lanjut dengan data seadanya */ }
    const r = (byCustProd || {})[(conv.customer_id || '') + '|' + (conv.product_id || '')] || null;
    const uid = Auth.getUser()?.id;

    // Semua order customer ini (per customer_id + nomor HP), bukan cuma produk chat ini
    let orders = [];
    try {
      const hp = varianHP(cust?.wa_number || r?.phone);
      const ors = [];
      if (conv.customer_id) ors.push(`customer_id.eq.${conv.customer_id}`);
      if (hp.length) ors.push(`customer_phone.in.(${hp.map(encodeURIComponent).join(',')})`);
      if (ors.length) {
        orders = await sbGet(`orders_new?user_id=eq.${uid}&or=(${ors.join(',')})&select=id,product_id,product_nama,qty,metode,harga,status,status_tracking,sampai,sampai_at,created_at&order=created_at.desc&limit=200`);
      }
    } catch (e) { console.error('[CRM] order customer:', e); }

    // Jadwal Follow up CRM untuk order acuan
    let jadwal = null;
    if (r?.order_id) {
      try {
        jadwal = await sbGet(`crm_fu_jadwal?order_id=eq.${r.order_id}&select=jadwal_at,status,sent_at,crm_fu_aturan(nama)&order=jadwal_at.asc`);
      } catch (e) { jadwal = null; }
    }

    // RTS dari data validasi (sumber yang sama dengan Deteksi Customer di mode biasa)
    let validasi = null;
    if (cust?.wa_number) {
      try {
        const resp = await fetch(`/api/ai-suggest?action=risk&wa_number=${encodeURIComponent(cust.wa_number)}`);
        if (resp.ok) validasi = (await resp.json())?.rts || null;
      } catch (e) { validasi = null; }
    }
    if (seq !== panelSeq) return; // sudah pindah chat

    const aktifOrders = orders.filter(o => o.status !== 'cancelled');
    const rtsBotwa = orders.filter(o => RTS_TRACK.includes(String(o.status_tracking || '').toUpperCase())).length;
    const rtsVal = validasi?.retur || 0;
    const pernahRts = rtsBotwa > 0 || rtsVal > 0;
    const last = r ? (orders.find(o => o.id === r.order_id) || null) : null;

    let html = '';

    // 1) Order terakhir
    if (r) {
      const metode = metodeTeks(last?.metode || r.metode) || '-';
      let isi = baris('Produk', esc(r.produk)) + baris('Qty', r.qty + ' box') + baris('Metode', metode) +
        baris('Sampai', `${tgl(r.sampai_at)} · H+${r.hari_sejak}`);
      if (pernahRts) {
        isi += `<div style="margin-top:6px;padding:6px 8px;border-radius:6px;font-size:11px;background:rgba(239,68,68,.1);color:#ef4444">⚠️ Nomor ini pernah RTS, repeat berikutnya wajib transfer.</div>`;
      }
      html += kartu('📦 Order terakhir', isi);

      // 2) Stok customer
      let stok;
      if (r.habis_at && r.durasi) {
        const total = r.durasi * r.qty;
        const sisa = Math.max(0, r.sisa_hari);
        const pct = Math.max(0, Math.min(100, Math.round(sisa / total * 100)));
        const w = warnaRow(r);
        const ket = r.sisa_hari < 0 ? `sudah lewat ${-r.sisa_hari} hari` : r.sisa_hari === 0 ? 'habis hari ini' : `${r.sisa_hari} hari lagi`;
        stok = baris('Perkiraan habis', tgl(r.habis_at)) +
          `<div style="font-size:11px;color:${w.c};text-align:right;margin-bottom:4px">${ket}</div>` +
          `<div style="height:6px;border-radius:3px;background:rgba(148,163,184,.2);overflow:hidden"><div style="height:100%;width:${pct}%;background:${w.c}"></div></div>` +
          `<div style="font-size:10px;color:#94a3b8;margin-top:4px">${r.durasi} hari × ${r.qty} box = ${total} hari</div>`;
      } else {
        stok = `<div style="font-size:12px;color:#94a3b8">Durasi konsumsi ${esc(r.produk)} belum diisi, jadi perkiraan habis belum bisa dihitung.</div>`;
      }
      html += kartu('⏳ Stok customer', stok);
    } else {
      html += kartu('📦 Order terakhir', `<div style="font-size:12px;color:#94a3b8">Belum ada paket yang sampai untuk chat ini.</div>`);
    }

    // 3) Riwayat belanja (omzet = harga produk, tanpa ongkir/fee)
    const totalBelanja = aktifOrders.reduce((a, o) => a + (Number(o.harga) || 0), 0);
    const repeat = r?.sudah_repeat || aktifOrders.length > 1;
    html += kartu('🧾 Riwayat belanja',
      baris('Jumlah order', aktifOrders.length) + baris('Total belanja', rp(totalBelanja)) +
      baris('Pernah repeat', repeat ? '✅ Ya' : 'Belum'));

    // 4) Follow up CRM
    let fu;
    if (jadwal === null) fu = `<div style="font-size:12px;color:#94a3b8">Jadwal follow up belum bisa dibaca.</div>`;
    else if (!jadwal.length) fu = `<div style="font-size:12px;color:#94a3b8">Belum ada jadwal. Atur di <a href="crm-followup.html" style="color:inherit;text-decoration:underline">Follow up CRM</a>.</div>`;
    else {
      const next = jadwal.find(j => j.status === 'menunggu');
      const terkirim = jadwal.filter(j => j.status === 'terkirim');
      fu = baris('Berikutnya', next ? `${esc(next.crm_fu_aturan?.nama || '-')}<div style="font-weight:400;color:#94a3b8;font-size:11px">${tglJam(next.jadwal_at)}</div>` : '-') +
        baris('Sudah terkirim', terkirim.length ? `${terkirim.length}× (terakhir ${tglJam(terkirim[terkirim.length - 1].sent_at)})` : '0');
    }
    html += kartu('🗓️ Follow up CRM', fu);

    // 5) Riwayat RTS (kecil)
    const rtsTeks = pernahRts
      ? `<span style="color:#ef4444">${[rtsBotwa ? rtsBotwa + '× RTS di Botwa' : '', rtsVal ? rtsVal + '× RTS di data validasi' : ''].filter(Boolean).join(', ')}</span>`
      : `<span style="color:#22c55e">Tidak pernah RTS</span>`;
    html += `<div style="margin:10px 12px 12px;font-size:11px;color:#94a3b8">Riwayat RTS: ${rtsTeks}${validasi ? ` · data validasi ${validasi.total} order` : ''}</div>`;

    box.innerHTML = html;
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
    // Tab atas: ganti tab percakapan biasa dengan tab status CRM
    const bar = document.getElementById('filter-bar');
    if (bar && !document.getElementById('crm-tabs')) {
      bar.querySelectorAll(':scope > .ftab').forEach(b => { b.style.display = 'none'; });
      const wrap = document.createElement('span');
      wrap.id = 'crm-tabs';
      wrap.style.cssText = 'display:contents';
      wrap.innerHTML = TABS.map(([id, t]) =>
        `<button class="ftab${id === fase ? ' active' : ''}" data-crm-tab="${id}">${t} <span class="fn" id="crm-fn-${id}">0</span></button>`
      ).join('');
      bar.prepend(wrap);
      wrap.querySelectorAll('button[data-crm-tab]').forEach(btn => {
        btn.onclick = () => {
          fase = btn.getAttribute('data-crm-tab');
          wrap.querySelectorAll('.ftab').forEach(b => b.classList.toggle('active', b === btn));
          if (typeof window.renderInbox === 'function') window.renderInbox();
        };
      });
    }
    // Panel kanan: Deteksi Customer + SLA diganti Info Repeat Order
    const board = document.getElementById('case-board');
    if (board && !document.getElementById('crm-panel')) {
      const head = board.querySelector('.cb-header');
      const det = board.querySelector('.detect-section');
      const sla = board.querySelector('.sla-section');
      if (det) det.style.display = 'none';
      if (sla) sla.style.display = 'none';
      if (head) head.textContent = '🔁 Info Repeat Order';
      const p = document.createElement('div');
      p.id = 'crm-panel';
      p.innerHTML = '<div style="padding:14px;font-size:12px;color:#94a3b8">Pilih percakapan.</div>';
      if (head) head.insertAdjacentElement('afterend', p); else board.prepend(p);
    }
  }

  const api = { aktif, filter, tag, panel, count: 0 };
  window.CrmInbox = api;

  if (aktif) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupUI);
    else setupUI();
    // Sidebar CRM disisipkan app.js setelah DOM siap; rapikan tanda aktif sekali lagi
    setTimeout(setupUI, 300);
  }
})();

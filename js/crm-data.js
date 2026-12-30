/* ══════════════════════════════════════════
   CRM tahap 1 · data bersama untuk halaman Percakapan CRM & Ringkasan CRM
   Hanya MEMBACA orders_new, products, conversations milik user yang login.
   Tidak mengirim apa pun dan tidak mengubah data.

   Satu baris CRM = satu customer + satu produk yang paketnya sudah sampai
   (orders_new.sampai = true dan sampai_at terisi, diisi tracking/mengantar).
   - order acuan      : order terakhir yang sudah sampai
   - perkiraan habis  : sampai_at + durasi_konsumsi_hari × qty (box)
   - sudah repeat     : ada order produk yang sama dibuat SETELAH paket
                        pertama sampai (order dibatalkan tidak dihitung)
   - repeat jalan     : ada order baru setelah paket terakhir sampai,
                        tapi belum sampai
══════════════════════════════════════════ */
(function () {
  const DAY = 86400000;

  function headers() {
    return { apikey: window.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + window.SUPABASE_ANON_KEY };
  }

  async function getAll(table, query) {
    const PAGE = 1000, all = [];
    for (let offset = 0; offset < 50000; offset += PAGE) {
      const sep = query.includes('?') ? '&' : '?';
      const r = await fetch(`${window.SUPABASE_URL}/rest/v1/${table}${query}${sep}limit=${PAGE}&offset=${offset}`, { headers: headers() });
      const rows = await r.json();
      if (!r.ok || !Array.isArray(rows)) throw new Error(rows?.message || `Gagal baca ${table}`);
      all.push(...rows);
      if (rows.length < PAGE) break;
    }
    return all;
  }

  function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
  function daysBetween(a, b) { return Math.floor((startOfDay(b) - startOfDay(a)) / DAY); }

  async function load(userId) {
    const [orders, products, convs] = await Promise.all([
      getAll('orders_new', `?user_id=eq.${userId}&select=id,customer_id,conversation_id,product_id,product_nama,customer_nama,customer_phone,qty,metode,status,created_at,sampai,sampai_at,status_tracking&order=created_at.asc,id.asc`),
      getAll('products', `?user_id=eq.${userId}&select=*`),
      getAll('conversations', `?user_id=eq.${userId}&select=id,last_msg_at,status&order=created_at.asc,id.asc`),
    ]);

    const prodMap = {};
    products.forEach(p => { prodMap[p.id] = p; });
    const hasDurasiCol = products.length > 0 &&
      Object.prototype.hasOwnProperty.call(products[0], 'durasi_konsumsi_hari');
    const convMap = {};
    convs.forEach(c => { convMap[c.id] = c; });

    // Kelompokkan per customer + produk
    const groups = {};
    orders.forEach(o => {
      if (o.status === 'cancelled') return;
      const cust = o.customer_id || ('hp:' + (o.customer_phone || o.id));
      const key = cust + '|' + (o.product_id || '-');
      (groups[key] = groups[key] || []).push(o);
    });

    const now = new Date();
    const rows = [];
    Object.values(groups).forEach(list => {
      const delivered = list.filter(o => o.sampai && o.sampai_at)
        .sort((a, b) => new Date(a.sampai_at) - new Date(b.sampai_at));
      if (!delivered.length) return;
      const first = delivered[0];
      const last = delivered[delivered.length - 1];
      const firstSampai = new Date(first.sampai_at);
      const lastSampai = new Date(last.sampai_at);

      const repeatOrders = list.filter(o => new Date(o.created_at) > firstSampai);
      const pendingRepeat = list.filter(o => new Date(o.created_at) > lastSampai && !(o.sampai && o.sampai_at));

      const prod = prodMap[last.product_id] || null;
      const durasi = prod && prod.durasi_konsumsi_hari ? Number(prod.durasi_konsumsi_hari) : null;
      const qty = Math.max(1, Number(last.qty) || 1);
      const habisAt = durasi ? new Date(lastSampai.getTime() + durasi * qty * DAY) : null;
      const sisaHari = habisAt ? daysBetween(now, habisAt) : null;

      let fase;
      if (pendingRepeat.length) fase = 'repeat_jalan';
      else if (!habisAt) fase = 'durasi_kosong';
      else if (sisaHari < 0) fase = 'sudah_habis';
      else if (sisaHari <= 7) fase = 'akan_habis';
      else fase = 'masih_pakai';

      const conv = last.conversation_id ? convMap[last.conversation_id] : null;
      rows.push({
        key: (last.customer_id || last.customer_phone) + '|' + last.product_id,
        customer_id: last.customer_id,
        nama: last.customer_nama || '-',
        phone: last.customer_phone || '',
        product_id: last.product_id,
        produk: (prod && prod.nama) || last.product_nama || '-',
        qty,
        order_id: last.id,
        metode: last.metode || null,
        conversation_id: last.conversation_id,
        last_msg_at: conv ? conv.last_msg_at : null,
        sampai_at: lastSampai,
        first_sampai_at: firstSampai,
        hari_sejak: daysBetween(lastSampai, now),
        durasi,
        habis_at: habisAt,
        sisa_hari: sisaHari,
        jumlah_sampai: delivered.length,
        sudah_repeat: repeatOrders.length > 0,
        jumlah_repeat: repeatOrders.length,
        repeat_jalan: pendingRepeat.length > 0,
        fase,
      });
    });

    return { rows, products, prodMap, hasDurasiCol, orders };
  }

  const FASE_LABEL = {
    repeat_jalan:  { t: 'Repeat jalan',   c: '#86efac', b: 'rgba(34,197,94,.12)' },
    akan_habis:    { t: 'Akan habis',     c: '#fcd34d', b: 'rgba(245,158,11,.14)' },
    sudah_habis:   { t: 'Sudah habis',    c: '#fda4af', b: 'rgba(244,63,94,.12)' },
    masih_pakai:   { t: 'Masih pakai',    c: '#93c5fd', b: 'rgba(59,130,246,.12)' },
    durasi_kosong: { t: 'Durasi kosong',  c: '#94a3b8', b: 'rgba(148,163,184,.12)' },
  };

  window.CRMData = { load, FASE_LABEL, daysBetween, DAY };
})();

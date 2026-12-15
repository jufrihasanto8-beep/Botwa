/**
 * Follow-up Repeat Order — pesan proaktif ke customer yang barangnya SUDAH SAMPAI.
 *
 * Semua aturan FU repeat ada di file ini: template pesan, kapan dikirim, siapa yang
 * dilewati, akun mana yang boleh, klaim anti-dobel, dan kirim. api/followup.js cuma
 * memanggil jalankanRepeatFU() sekali. Mau ubah skema → cukup ubah CONFIG di bawah.
 *
 * Bukan function Vercel baru (ada di api/_lib), jadi tidak menambah jumlah function.
 * Cara melayani customer lama di chat (prompt) ada di repeat-context.js.
 *
 * MATI default. Nyala hanya kalau env REPEAT_FU_ENABLED=true.
 * Preview tanpa kirim: GET /api/followup?secret=...&repeat_preview=1
 *
 * Aturan Alam: tidak ada janji harga/diskon/bonus baru di pesan FU.
 */

const { sbGet, sbPost, sbPatch } = require('./helpers');
const { susunKonteks, ambilOrdersCustomer, ambilMasaPakai, namaPanggilan, jendelaMauHabis } = require('./repeat-context');

// ══════════════════════════════════════════════════════════
//  CONFIG — ubah di sini
// ══════════════════════════════════════════════════════════
const CONFIG = {
  // Jam kirim (WIB, jam bulat, inklusif): 9 s/d 19 → 09.00–19.59
  jamMulai: 9,
  jamSelesai: 19,

  // Maksimal pesan FU repeat per sekali jalan cron
  maxPerRun: Number(process.env.REPEAT_FU_MAX_PER_RUN) || 10,

  // Akun yang boleh dapat FU: akun di company ini (tabel companies, kolom assigned_user_ids).
  // REPEAT_FU_USER_IDS (dipisah koma) menggantikan daftar company kalau diisi.
  // Daftar kosong / gagal dibaca → tidak kirim ke siapa pun.
  company: process.env.REPEAT_FU_COMPANY || 'Adsy',
  userIds: String(process.env.REPEAT_FU_USER_IDS || '').split(',').map(x => x.trim()).filter(Boolean),

  // Order sampai yang dilihat: antara lookbackHari s/d minHariSetelahSampai hari lalu
  lookbackHari: 120,
  minHariSetelahSampai: 3,

  // Customer baru chat dalam sekian jam terakhir → jangan diganggu
  jedaChatCustomerJam: 24,

  // Kapan tiap stage dikirim (masing-masing max 1x per order).
  // Perkiraan habis = masa pakai produk per pcs × qty (lihat repeat-context.js).
  stage: {
    // hari ke-X..Y setelah sampai: tanya pemakaian, tanpa jualan
    cek_pakai: { hariDari: 3, hariSampai: 5 },
    // mulai N hari sebelum perkiraan habis (maks, makin pendek kalau pemakaiannya pendek)
    // s/d M hari sesudahnya: ajak lanjut
    mau_habis: { maksHariSebelumHabis: 5, hariSesudahHabis: 7 },
  },

  // Template pesan. Placeholder: {kak} {produk}
  templates: {
    cek_pakai: `Halo {kak} 😊 Paket {produk}-nya sudah sampai beberapa hari lalu ya. Sudah mulai dipakai belum kak? Kalau ada yang mau ditanyakan soal cara pakainya, langsung chat aja ya 🙏`,
    mau_habis: `Halo {kak} 😊 Gimana pemakaian {produk}-nya sejauh ini? Kalau dipakai rutin, biasanya sebentar lagi mau habis nih kak. Kalau mau lanjut supaya pemakaiannya nggak putus, kabari aja ya, nanti aku bantu kirim ke alamat yang sama 🙏`,
  },
};

const FU_TEMPLATES = CONFIG.templates;
const FU_STAGES = Object.keys(CONFIG.stage);
const DAY_MS = 24 * 60 * 60 * 1000;

// ── Aturan murni (dites di repeat-context.test.js) ───────

function isRepeatFUEnabled() {
  return String(process.env.REPEAT_FU_ENABLED || '').toLowerCase() === 'true';
}

/**
 * Stage FU yang jatuh tempo untuk 1 order sampai.
 * @param ctx  hasil susunKonteks (hariSejakSampai, sisaHari, perkiraanHabis)
 * @param sudahTerkirim  {cek_pakai: tgl, mau_habis: tgl} untuk order ini
 * @return 'cek_pakai' | 'mau_habis' | null
 */
function stageFUJatuhTempo(ctx, sudahTerkirim = {}, cfg = CONFIG) {
  if (!ctx || ctx.hariSejakSampai == null) return null;
  const sent = sudahTerkirim || {};
  const mh = cfg.stage.mau_habis;
  const ck = cfg.stage.cek_pakai;
  const jendela = Math.min(mh.maksHariSebelumHabis, ctx.jendelaMauHabis ?? jendelaMauHabis(ctx.perkiraanHabis));
  const masukMauHabis = ctx.sisaHari != null && ctx.sisaHari <= jendela;
  if (!sent.mau_habis && masukMauHabis && ctx.sisaHari >= -mh.hariSesudahHabis) return 'mau_habis';
  // cek_pakai hanya kalau belum masuk jendela mau_habis (produk masa pakai pendek
  // langsung ke mau_habis, tidak dapat 2 pesan berdekatan)
  if (!sent.cek_pakai && !masukMauHabis
      && ctx.hariSejakSampai >= ck.hariDari && ctx.hariSejakSampai <= ck.hariSampai) return 'cek_pakai';
  return null;
}

function isiTemplateFU(stage, ctx, templates = FU_TEMPLATES) {
  const tpl = templates[stage];
  if (!tpl) return null;
  const panggil = namaPanggilan(ctx?.nama);
  return tpl
    .replace(/\{kak\}/g, panggil ? `Kak ${panggil}` : 'Kak')
    .replace(/\{produk\}/g, ctx?.produkNama || 'produk');
}

// ── Akses DB ─────────────────────────────────────────────

async function akunRepeatFU(cfg = CONFIG) {
  if (cfg.userIds.length) return cfg.userIds;
  const rows = await sbGet('companies',
    `?name=ilike.${encodeURIComponent(cfg.company)}&aktif=eq.true&select=assigned_user_ids&limit=5`
  ).catch(() => []);
  return [...new Set(rows.flatMap(r => Array.isArray(r.assigned_user_ids) ? r.assigned_user_ids : []))];
}

/**
 * Jalankan FU repeat sekali.
 * @param kirimWA      (sessionId, jid, pesan, convId) → antrikan WA (dari followup.js)
 * @param getWaSession (userId, productId) → wa session id (dari followup.js)
 */
async function jalankanRepeatFU({
  now, jamWIB, todayWIB, activeProductIds = [], preview = false,
  isTimeUp = () => false, kirimWA, getWaSession, cfg = CONFIG,
}) {
  const hasil = { kandidat: 0, terkirim: 0, rencana: [] };
  if (!preview && (jamWIB < cfg.jamMulai || jamWIB > cfg.jamSelesai)) return { ...hasil, skip: 'di_luar_jam' };
  if (!activeProductIds.length) return hasil;
  if (!preview && (typeof kirimWA !== 'function' || typeof getWaSession !== 'function')) return { ...hasil, skip: 'tanpa_pengirim' };

  const akunBoleh = await akunRepeatFU(cfg);
  if (!akunBoleh.length) return { ...hasil, skip: 'tidak_ada_akun' };
  hasil.akun = akunBoleh.length;

  // Masa pakai per pcs per produk (products.masa_pakai_hari); kosong → cadangan
  const masaPakai = await ambilMasaPakai(activeProductIds);
  hasil.masa_pakai = masaPakai;
  hasil.produk_tanpa_masa_pakai = activeProductIds.filter(id => !masaPakai[id]).length;

  const dari   = new Date(now.getTime() - cfg.lookbackHari * DAY_MS).toISOString();
  const sampai = new Date(now.getTime() - cfg.minHariSetelahSampai * DAY_MS).toISOString();
  const orders = await sbGet('orders_new',
    `?sampai=eq.true&status=neq.cancelled&sampai_at=gte.${dari}&sampai_at=lte.${sampai}`
    + `&product_id=in.(${activeProductIds.join(',')})`
    + `&user_id=in.(${akunBoleh.join(',')})`
    + `&select=id,user_id,customer_id,conversation_id,product_id,product_nama,qty,metode,alamat,customer_nama,status,sampai,sampai_at,updated_at,created_at`
    + `&order=sampai_at.desc&limit=1500`
  ).catch(() => []);

  // 1 order sampai terbaru per customer
  const perCustomer = new Map();
  for (const o of orders) {
    const k = `${o.user_id}:${o.customer_id}`;
    const prev = perCustomer.get(k);
    if (!prev || new Date(o.sampai_at) > new Date(prev.sampai_at)) perCustomer.set(k, o);
  }

  for (const order of perCustomer.values()) {
    if (isTimeUp()) break;
    if (!preview && hasil.terkirim >= cfg.maxPerRun) break;
    if (!order.conversation_id || !order.customer_id) continue;
    if (!akunBoleh.includes(order.user_id)) continue;

    // Cek cepat stage dari order ini saja
    const ctxAwal = susunKonteks([order], { now, masaPakai });
    const convs = await sbGet('conversations',
      `?id=eq.${order.conversation_id}&select=id,user_id,customer_id,product_id,status,state&limit=1`
    ).catch(() => []);
    const conv = convs[0];
    if (!conv) continue;
    const s = conv.state || {};

    // Riwayat FU repeat order ini (sejak tanggal sampai, WIB) di followup_queue.
    // Bukan di state, karena state di-reset waktu chat selesai dibuka ulang.
    const tglSampaiWIB = new Date(new Date(order.sampai_at).getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const riwayat = await sbGet('followup_queue',
      `?conversation_id=eq.${conv.id}&fu_stage=like.repeat_*&fu_day=gte.${tglSampaiWIB}&select=fu_stage,fu_day`
    ).catch(() => null);
    if (riwayat === null) continue; // gagal baca riwayat → jangan kirim (hindari dobel)
    const sudah = {};
    for (const r of riwayat) sudah[String(r.fu_stage).replace(/^repeat_/, '')] = r.fu_day;
    const stage = stageFUJatuhTempo(ctxAwal, sudah, cfg);
    if (!stage) continue;
    hasil.kandidat++;

    // Dilewati: eskalasi, cancel, minta stop, paket bermasalah
    if (conv.status === 'eskalasi' || s.is_cancelled || s.repeat_fu_stop) continue;
    if (s.delivery_issue && !s.delivery_issue_resolved) continue;

    const custs = await sbGet('customers',
      `?id=eq.${order.customer_id}&select=id,wa_number,nama,reply_jid,opt_out_promo,alamat&limit=1`
    ).catch(() => []);
    const cust = custs[0];
    if (!cust?.wa_number || cust.opt_out_promo) continue;

    // Pastikan ini memang order sampai terakhir & tidak ada order baru berjalan
    const semua = await ambilOrdersCustomer(order.user_id, order.customer_id);
    const ctx = susunKonteks(semua, { now, convState: s, customer: cust, masaPakai });
    if (!ctx || ctx.orderId !== order.id) continue;

    // Customer baru chat → jangan diganggu
    const lastCust = await sbGet('conv_messages',
      `?conversation_id=eq.${conv.id}&role=eq.customer&order=created_at.desc&limit=1&select=created_at`
    ).catch(() => []);
    if (lastCust[0]?.created_at
        && now.getTime() - new Date(lastCust[0].created_at).getTime() < cfg.jedaChatCustomerJam * 60 * 60 * 1000) continue;

    const pesan = isiTemplateFU(stage, ctx, cfg.templates);
    if (!pesan) continue;

    if (preview) {
      hasil.rencana.push({ stage, conv: conv.id, order: order.id, customer: cust.nama || cust.wa_number,
        hari_sejak_sampai: ctx.hariSejakSampai, sisa_hari: ctx.sisaHari,
        masa_pakai_per_pcs: ctx.masaPakaiPerPcs, sumber_masa_pakai: ctx.sumberMasaPakai, pesan });
      continue;
    }

    // Klaim dulu SEBELUM kirim: /api/followup kadang terpanggil 2x bersamaan.
    // Unique index followup_queue_repeat_unik (conversation_id, fu_stage, fu_day) bikin
    // insert kedua gagal → panggilan kedua tidak ikut kirim. Insert gagal apa pun → jangan kirim.
    const diklaim = await sbPost('followup_queue', {
      conversation_id: conv.id,
      product_id: order.product_id || conv.product_id || null,
      fu_stage: `repeat_${stage}`,
      fu_day: todayWIB,
      status: 'sent',
    }).then(() => true).catch(e => {
      console.log(`[fu-repeat] Lewati ${conv.id} ${stage}: klaim gagal (${String(e.message).slice(0, 120)})`);
      return false;
    });
    if (!diklaim) continue;

    const waSession = await getWaSession(conv.user_id, order.product_id || conv.product_id);
    kirimWA(waSession, cust.reply_jid || cust.wa_number, pesan, conv.id);
    await sbPost('conv_messages', { conversation_id: conv.id, role: 'ai', isi: `[FU Repeat ${stage}] ${pesan}` }).catch(() => {});
    await sbPatch('conversations', `?id=eq.${conv.id}`, { last_msg_at: now.toISOString() }).catch(() => {});
    hasil.terkirim++;
    console.log(`[fu-repeat] ${stage} → ${cust.nama || cust.wa_number} (order ${order.id}, ${ctx.hariSejakSampai} hari sejak sampai)`);
  }
  return hasil;
}

module.exports = {
  CONFIG,
  FU_TEMPLATES,
  FU_STAGES,
  isRepeatFUEnabled,
  stageFUJatuhTempo,
  isiTemplateFU,
  akunRepeatFU,
  jalankanRepeatFU,
};

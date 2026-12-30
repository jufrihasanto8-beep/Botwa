const { SUPABASE_URL, sbH, sbGet, sbPost, sbPatch, normalizeWA } = require('./helpers');
const { hapusPenandaFoto } = require('./penanda-foto');

/* ── FIND / CREATE CUSTOMER ───────────────────────────────── */
async function findOrCreateCustomer(userId, waNumber, nama, replyJid = null) {
  const normalized = normalizeWA(waNumber);
  const isLid      = replyJid && replyJid.includes('@lid');

  // Cari by wa_number dulu
  let existing = await sbGet('customers', `?user_id=eq.${userId}&wa_number=eq.${normalized}`);
  if (existing.length) {
    const c = existing[0];
    // Update reply_jid kalau belum ada (agar lookup future bisa by LID juga)
    if (replyJid && !c.reply_jid) {
      await sbPatch('customers', `?id=eq.${c.id}`, { reply_jid: replyJid }).catch(() => {});
      c.reply_jid = replyJid;
    }
    return c;
  }

  // Kalau tidak ketemu, cari by reply_jid (handle LID yang sudah tersimpan sebelumnya)
  if (replyJid) {
    const byJid = await sbGet('customers', `?user_id=eq.${userId}&reply_jid=eq.${encodeURIComponent(replyJid)}`);
    if (byJid.length) {
      // Ketemu by LID — update wa_number ke nomor asli yang sudah resolve
      const old = byJid[0];
      const updates = {};
      if (old.wa_number !== normalized && !isLid) {
        updates.wa_number = normalized;
        old.wa_number = normalized;
        console.log(`[customer] Update wa_number LID → ${normalized} untuk id=${old.id}`);
      }
      if (Object.keys(updates).length) {
        await sbPatch('customers', `?id=eq.${old.id}`, updates).catch(() => {});
      }
      return old;
    }
  }

  // Benar-benar customer baru — simpan reply_jid kalau LID agar next message bisa lookup
  const rows = await sbPost('customers', {
    user_id: userId,
    wa_number: normalized,
    nama: nama || normalized,
    ...(isLid ? { reply_jid: replyJid } : {}),
  });
  return rows[0];
}

/* ── FIND / CREATE CONVERSATION ──────────────────────────── */
// Satu sesi "buka ulang" chat closing: selama belum ada order baru & belum lewat 3 hari,
// pesan berikutnya tidak me-reset state lagi.
const REOPEN_SESI_MS = 3 * 24 * 60 * 60 * 1000;

async function findOrCreateConversation(userId, customerId, sumber, productId) {
  // Kalau ada productId, cari conversation spesifik untuk produk itu dulu
  // Ini penting agar chat Notelli & Jawara tidak tercampur di inbox
  let existing = [];
  if (productId) {
    existing = await sbGet('conversations',
      `?user_id=eq.${userId}&customer_id=eq.${customerId}&product_id=eq.${productId}&order=created_at.desc&limit=1`
    ).catch(() => []);
  }
  // Fallback kalau productId null: cari conv APAPUN untuk customer ini (hindari duplikat)
  // Prioritas: conv product_id=null dulu, lalu conv aktif terbaru mana pun
  if (!existing.length && !productId) {
    existing = await sbGet('conversations',
      `?user_id=eq.${userId}&customer_id=eq.${customerId}&product_id=is.null&order=created_at.desc&limit=1`
    ).catch(() => []);
    // Kalau masih kosong, pakai conv aktif terbaru (apapun product_id-nya)
    // Mencegah duplikat conversation untuk customer yang sama
    if (!existing.length) {
      existing = await sbGet('conversations',
        `?user_id=eq.${userId}&customer_id=eq.${customerId}&order=last_msg_at.desc&limit=1`
      ).catch(() => []);
      if (existing.length) {
        console.log(`[findConv] Reuse conv ${existing[0].id} (product=${existing[0].product_id}) untuk customer ${customerId} — productId null, hindari duplikat`);
      }
    }
  }

  if (existing.length) {
    const conv = existing[0];
    // Kalau sudah di-closing → tetap di Closing, tandai has_new_message
    if (conv.status === 'selesai') {
      const reopenedAt = new Date().toISOString();
      const prevState = conv.state || {};
      const orderTerakhir = prevState.last_order_id || prevState.closed_order_id || null;

      // Pesan lanjutan di chat yang SUDAH dibuka ulang (belum ada order baru sejak itu) → jangan reset lagi.
      // Dulu tiap pesan customer me-reset state (qty, wilayah, kelurahan hilang) → bot tanya kelurahan terus
      // dan qty 2 box balik ke 1 (kasus Hermanto 13 Des).
      const reopenMasihJalan = !!prevState.reopened_at && !prevState.order_placed
        && (prevState.reopen_setelah_order || null) === orderTerakhir
        && (Date.now() - Date.parse(prevState.reopened_at)) < REOPEN_SESI_MS;
      if (reopenMasihJalan) {
        const updated = await sbPatch('conversations', `?id=eq.${conv.id}`, { last_msg_at: reopenedAt });
        if (!prevState.has_new_message) await updateConvState(conv.id, { has_new_message: true }).catch(() => {});
        const row = updated[0] || conv;
        return { ...row, state: { ...(row.state || prevState), has_new_message: true } };
      }

      console.log(`Re-open conversation ${conv.id} — tetap di Closing, set has_new_message`);
      const newState = {
        tahap: 'sambut',
        is_form_lead: prevState.is_form_lead || false,
        produk_locked: !!prevState.produk_locked,
        reopened_at: reopenedAt,
        has_new_message: true, // tampil badge "Pelanggan Baru" di tab Closing
        // PERTAHANKAN closed_order_id — penanda permanen bahwa conversation ini sudah pernah closing
        // Bot tidak akan proses order baru di conversation yang sama
        closed_order_id: prevState.closed_order_id || null,
        // PERTAHANKAN penanda batal — tanpa ini notif "Pembatalan Order" kekirim lagi tiap pesan baru
        // dan jawaban "YA/TIDAK" atas pertanyaan batal tidak kebaca
        cancel_order_id:        prevState.cancel_order_id || null,
        cancel_confirm_pending: prevState.cancel_confirm_pending || null,
        // Order terbaru (repeat order) & penanda sesi buka ulang — lihat api/_lib/repeat-order.js
        ...(prevState.last_order_id ? { last_order_id: prevState.last_order_id } : {}),
        reopen_setelah_order: orderTerakhir,
        // Simpan data lama sebagai referensi repeat order → bot konfirmasi "kirim ke alamat yang sama?"
        // Pakai nilai prev_* kalau sesi sebelumnya sudah dibuka ulang (supaya tidak hilang)
        prev_wilayah:      prevState.wilayah      || prevState.prev_wilayah      || null,
        prev_wilayah_data: prevState.wilayah_data || prevState.prev_wilayah_data || null,
        prev_alamat:       prevState.alamat       || prevState.prev_alamat       || null,
        prev_keluhan:      prevState.keluhan      || prevState.prev_keluhan      || null,
        wilayah:      null,  // clear — diisi ulang setelah customer konfirmasi
        ongkir:       null,
        keluhan:      null,
        alamat:       null,
        metode_bayar: null,
        qty:          null,
        // Clear state transient
        proposed_wilayah:       null,
        pending_kecamatan:      null,
        followed_up:            false,
        followed_up_days:       [],
        order_placed:           false,
        awaiting_order_confirm: false,
        awaiting_order_correction: false,
        foto_terkirim:          false,
        // PERTAHANKAN delivery_issue fields — jangan sampai hilang saat re-open
        ...(prevState.delivery_issue ? {
          delivery_issue:        prevState.delivery_issue,
          delivery_issue_type:   prevState.delivery_issue_type,
          delivery_issue_at:     prevState.delivery_issue_at,
          delivery_issue_status: prevState.delivery_issue_status,
          delivery_issue_resi:   prevState.delivery_issue_resi,
          pengiriman_link_sent:  prevState.pengiriman_link_sent || false,
          delivery_issue_fu_count: prevState.delivery_issue_fu_count || 0,
        } : {}),
      };
      const updated = await sbPatch('conversations', `?id=eq.${conv.id}`, {
        status: 'selesai', // tetap di tab Closing
        last_msg_at: reopenedAt,
        ringkasan: null,
        state: newState,
      });
      return updated[0] || { ...conv, status: 'selesai', state: newState };
    }
    return conv;
  }

  // Customer baru sama sekali → buat conversation baru
  // Form lead = prioritas high, inbound/ctwa = low
  const prioritas = sumber === 'form' ? 'high' : 'low';
  const rows = await sbPost('conversations', {
    user_id: userId,
    customer_id: customerId,
    sumber,
    product_id: productId || null,
    status: 'baru',
    prioritas,
    state: { tahap: 'sambut', produk_locked: !!productId, is_form_lead: sumber === 'form' },
  });
  return rows[0];
}

/* ── ROUTING: CTWA referral → produk ─────────────────────── */
async function resolveProduct(userId, referral, messageText) {
  // 1. Coba dari CTWA referral
  if (referral?.ad_id || referral?.headline) {
    const identifier = referral.ad_id || referral.headline;
    const mapping = await sbGet('ad_mapping',
      `?user_id=eq.${userId}&identifier=eq.${encodeURIComponent(identifier)}&aktif=eq.true&limit=1`
    );
    if (mapping.length && mapping[0].product_id) {
      const prod = await sbGet('products', `?id=eq.${mapping[0].product_id}&aktif=eq.true&limit=1`);
      if (prod.length) return { product: prod[0], sumber: 'ctwa' };
    }
  }

  // 2. Fallback: deteksi dari isi chat (keyword sederhana)
  if (messageText) {
    const products = await sbGet('products', `?user_id=eq.${userId}&aktif=eq.true`);
    const msgLower = messageText.toLowerCase();
    for (const p of products) {
      const namaLower = p.nama.toLowerCase();
      if (msgLower.includes(namaLower) || namaLower.split(' ').some(w => w.length > 3 && msgLower.includes(w))) {
        return { product: p, sumber: 'inbound' };
      }
    }
    // Kembalikan produk pertama aktif jika hanya 1 produk
    if (products.length === 1) return { product: products[0], sumber: 'inbound' };
  }

  return { product: null, sumber: 'inbound' };
}

/* ── GET HISTORY & CONTEXT INJECTION ─────────────────────── */
async function getContextMessages(conversationId, afterTimestamp = null, limit = 20) {
  // Ambil N pesan TERAKHIR — caller bisa set limit lebih kecil kalau ada ringkasan
  const timeFilter = afterTimestamp ? `&created_at=gte.${encodeURIComponent(afterTimestamp)}` : '';
  const msgs = await sbGet('conv_messages',
    `?conversation_id=eq.${conversationId}&order=created_at.desc&limit=${limit}${timeFilter}`
  );
  msgs.reverse();

  const mapped = msgs.map(m => ({
    role: m.role === 'customer' ? 'user' : 'assistant',
    content: m.isi || '',
  })).filter(m => m.content.trim());

  // Gabungkan consecutive same role (Claude API wajib alternating)
  const result = [];
  for (const msg of mapped) {
    const last = result[result.length - 1];
    if (last && last.role === msg.role) {
      last.content += '\n' + msg.content;
    } else {
      result.push({ ...msg });
    }
  }

  // Harus mulai dari 'user'
  if (result.length && result[0].role === 'assistant') result.shift();

  // Harus diakhiri 'user' (Claude API tidak boleh berakhir dengan assistant)
  while (result.length && result[result.length - 1].role === 'assistant') result.pop();

  return result;
}

async function saveMessage(conversationId, role, isi, wamid = null, media = null) {
  const payload = { conversation_id: conversationId, role, isi: role === 'customer' ? isi : hapusPenandaFoto(isi) };
  if (wamid) payload.wamid = wamid;
  if (media) payload.media = media;
  try {
    return await sbPost('conv_messages', payload);
  } catch (e) {
    // 23505 = unique constraint violation (wamid sudah ada) — race condition, skip
    if (e.message?.includes('23505')) {
      console.log(`[saveMessage] Duplicate wamid ${wamid}, skip (race condition)`);
      return [];
    }
    throw e;
  }
}

/* ── UPDATE CONVERSATION STATE ───────────────────────────── */
// ⚠️ CATATAN: Fungsi ini punya potensi race condition jika 2 request masuk bersamaan.
// Debounce 1500ms di handler utama sudah mitigasi sebagian besar kasus.
// Untuk fix penuh, perlu pakai Supabase RPC dengan jsonb_concat atau optimistic locking.
async function updateConvState(convId, stateUpdate) {
  // Coba pakai RPC atomic merge dulu (race-condition safe)
  try {
    const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/merge_conv_state`, {
      method: 'POST',
      headers: sbH(),
      body: JSON.stringify({ p_conv_id: convId, p_state: stateUpdate }),
    });
    if (rpcRes.ok) return; // sukses atomic merge
    // RPC belum ada → fallback ke read-then-write
  } catch (_) {}

  // Fallback: read-then-write (bisa race tapi ada guard)
  const existing = await sbGet('conversations', `?id=eq.${convId}&limit=1`);
  if (!existing.length) return;
  const currentState = existing[0].state || {};
  const merged = { ...currentState, ...stateUpdate };

  await sbPatch('conversations', `?id=eq.${convId}`, {
    state: merged,
    last_msg_at: new Date().toISOString(),
  });
}

module.exports = {
  findOrCreateCustomer,
  findOrCreateConversation,
  resolveProduct,
  getContextMessages,
  saveMessage,
  updateConvState,
};

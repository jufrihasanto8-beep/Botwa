/**
 * Send WA message via Baileys server
 */

const { fetchWithTimeout } = require('./helpers');
const { logGroupSendFail, isGroupJid } = require('./group-fail-log');
const { hapusPenandaFoto } = require('./penanda-foto');

const BAILEYS_URL    = process.env.BAILEYS_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

/* ── KIRIM WA via Baileys server ──────────────────────────── */
// Note: VPS Baileys sudah handle typing indicator + humanDelay built-in di sendMessage()
async function sendWA(sessionId, waNumber, message, isOutbound = false, imageUrl = null, caption = null) {
  if (!BAILEYS_URL) throw new Error('BAILEYS_URL belum diset');
  // Pengaman terakhir: penanda [KIRIM_FOTO] tidak boleh sampai ke WA (jalur mana pun)
  message = hapusPenandaFoto(message);
  caption = hapusPenandaFoto(caption);
  let res;
  try {
  res = await fetchWithTimeout(`${BAILEYS_URL}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: WEBHOOK_SECRET,
      session_id: sessionId,
      wa_number: waNumber,
      message: imageUrl ? undefined : (message || ''),
      is_outbound: isOutbound,
      image_url: imageUrl || undefined,
      caption: caption || undefined,
    }),
  }, 30000); // 30 detik (text + gambar)
  } catch (e) {
    // aborted / timeout / worker unreachable
    if (isGroupJid(waNumber)) {
      await logGroupSendFail({ sessionId, groupJid: waNumber, route: 'send', alasan: e.message, message: message || caption });
    }
    throw e;
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    if (isGroupJid(waNumber)) {
      await logGroupSendFail({ sessionId, groupJid: waNumber, route: 'send', status: res.status, alasan: errText, message: message || caption });
    }
    throw new Error(`Baileys send error: ${errText}`);
  }
  return res.json();
}

module.exports = {
  sendWA,
};

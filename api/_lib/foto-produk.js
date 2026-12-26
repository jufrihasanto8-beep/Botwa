/**
 * Kirim foto produk ke customer + simpan ke riwayat chat (conv_messages.media)
 * supaya kelihatan di dashboard.
 */

const { sendWA } = require('./send');
const { saveMessage, updateConvState } = require('./customer');
const { buatCaptionFoto } = require('./penanda-foto');

/**
 * @param {object} p
 * @param {string} p.alasan  'penanda' (AI tulis [KIRIM_FOTO]) | 'kata-kunci' (regex cadangan)
 * @returns {Promise<boolean>} true kalau gambar terkirim
 */
async function kirimFotoProduk({ waSession, reply_jid, conversation, product, alasan = 'penanda' }) {
  if (!product?.gambar_url) {
    console.log(`[FOTO] Diminta (${alasan}) tapi produk "${product?.nama || '-'}" belum punya gambar_url — tidak dikirim`);
    return false;
  }
  await new Promise(r => setTimeout(r, 800));
  try {
    const caption = buatCaptionFoto(product);
    console.log(`[FOTO] Kirim (${alasan}) caption="${caption}"`);
    const res = await sendWA(waSession, reply_jid, null, false, product.gambar_url, caption);
    await updateConvState(conversation.id, { foto_terkirim: true }).catch(() => {});
    await saveMessage(conversation.id, 'ai', caption, res?.wamid || null, product.gambar_url)
      .catch(e => console.error('[FOTO] Gagal simpan ke riwayat chat:', e.message));
    console.log(`[FOTO] Gambar terkirim: ${product.gambar_url}`);
    return true;
  } catch (e) {
    console.error(`[FOTO] Gagal kirim gambar:`, e.message);
    return false;
  }
}

module.exports = { kirimFotoProduk };
